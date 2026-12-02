import { newAgentSummary } from './acquisition-agent-model';
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeQualityProfile } from "../search-quality";
import type { IngestRequest } from "./ingest-model";
import { acquisitionIsActive } from "../ingest-status";
import { isWorkDismissed, manifestWorkKey, workIsComplete } from '../manifest-dismissal';

export class ActiveAcquisitionError extends Error {
  constructor() { super("An acquisition is already active. Finish or pause it before starting another."); }
}

const path = () => join(process.env.BATCH_DIR || "/media/plex/.downloads/torrent-batch", "ingest-requests.json");
let chain: Promise<unknown> = Promise.resolve();
async function read(): Promise<IngestRequest[]> {
  try { return JSON.parse(await readFile(path(), "utf8")).requests || []; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
async function transact<T>(change: (requests: IngestRequest[]) => T): Promise<T> {
  const task = chain.catch(() => {}).then(async () => {
    const requests = await read();
    const result = change(requests);
    await mkdir(join(path(), ".."), { recursive: true });
    const temporary = `${path()}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, requests }, null, 2), { mode: 0o600 });
    await rename(temporary, path());
    return structuredClone(result);
  });
  chain = task;
  return task;
}
export async function listIngestRequests() { await chain.catch(() => {}); return read(); }

/** Hide fulfilled rows while retaining the acquisition history and normal Plex media. */
export function clearCompletedIngestWorks(target?: { requestId: string; workId: string }) {
  return transact(requests => {
    const eligible = requests.filter(request => !request.supersededBy && request.status !== 'cancelled');
    if (target) {
      const request = eligible.find(request => request.id === target.requestId);
      if (!request) throw new Error('Request not found');
      const work = request.works.find(work => work.id === target.workId);
      if (!work) throw new Error('Work not found');
      if (!workIsComplete(work)) throw new Error('Only complete works can be cleared');
    }
    const cleared: Array<{ requestId: string; workId: string; catalogKey: string }> = [];
    const dismissedAt = new Date().toISOString();
    for (const request of eligible) {
      if (target && request.id !== target.requestId) continue;
      for (const work of request.works) {
        if (target && work.id !== target.workId) continue;
        if (!workIsComplete(work) || isWorkDismissed(request, work)) continue;
        const key = manifestWorkKey(work);
        request.dismissedWorks ||= {};
        request.dismissedWorks[key] = { unitKeys: [...new Set(work.units.map(unit => unit.key))].sort(), dismissedAt };
        request.updatedAt = dismissedAt;
        cleared.push({ requestId: request.id, workId: work.id, catalogKey: key });
      }
    }
    return { ok: true, cleared: cleared.length, works: cleared };
  });
}

/** One operator workspace, independent of whether its downloads are still running. */
export function ensureConversationRequest(prompt: string, conversationId: string) {
  return transact(requests => {
    let request = requests.find(r => r.conversationId === conversationId && !r.supersededBy && r.status !== 'cancelled');
    request ||= requests.find(r => r.agent && !r.supersededBy && r.status !== 'cancelled' && ['planning','working','waiting'].includes(r.status));
    request ||= requests.find(r => r.agent && !r.supersededBy && r.status !== 'cancelled');
    if (!request) {
      const now = new Date().toISOString();
      request = { id:`ingest-${randomUUID()}`, prompt, status:'planning', approvedAt:now,
        createdAt:now, updatedAt:now, nextAttemptAt:now, qualityProfile:normalizeQualityProfile(undefined),
        works:[], sources:[], rejectedSources:[], progress:[], message:'Reading your message',
        agent:newAgentSummary(), presentations:[] };
      requests.unshift(request);
    }
    request.conversationId = conversationId;
    return request;
  });
}
export async function createIngestRequest(prompt: string, quality?: unknown) {
  prompt = prompt.trim();
  if (prompt.length < 4 || prompt.length > 8000) throw new Error("Describe your request in 4–8000 characters");
  return transact((requests) => {
    if (requests.some(acquisitionIsActive)) throw new ActiveAcquisitionError();
    const now = new Date().toISOString();
    const request: IngestRequest = { id: `ingest-${randomUUID()}`, prompt, status: "planning", approvedAt: now,
      createdAt: now, updatedAt: now, nextAttemptAt: now, qualityProfile: normalizeQualityProfile(quality),
      works: [], sources: [], rejectedSources: [], progress: [], message: "Building your Plex catalog plan",
      agent: newAgentSummary(), presentations: [] };
    requests.unshift(request);
    return request;
  });
}
export function resumeStoredIngestRequest(id: string, retryAi = false) {
  return transact((requests) => {
    const request = requests.find((entry) => entry.id === id);
    if (!request) throw new Error("Request not found");
    if (request.status === "cancelled") throw new Error("This request was cancelled. Submit a new request to start again.");
    if (requests.some((entry) => entry.id !== id && acquisitionIsActive(entry))) throw new ActiveAcquisitionError();
    if (request.agent) {
      if (!retryAi) throw new Error("Continue AI research explicitly to authorize more AI calls");
      request.agent.status = 'pending';
      delete request.agent.finishedAt;
      for (const work of request.works) for (const unit of work.units) if (unit.status === 'unresolved') { unit.status = 'missing'; delete unit.unresolvedReason; }
    }
    if (retryAi && !request.agent) {
      if (request.works.length || request.outline) throw new Error("This request already has a saved AI plan");
      delete request.aiPlanningAttemptedAt;
    }
    if (request.status === "complete") request.catalogUpdatedAt = "1970-01-01";
    for (const task of request.searchTasks || []) if (task.status === "waiting") task.nextAttemptAt = "1970-01-01";
    request.status = request.works.length ? "working" : "planning";
    request.nextAttemptAt = request.updatedAt = new Date().toISOString();
    request.message = "Resuming the approved request";
    return request;
  });
}
export function updateIngestRequest(id: string, change: (request: IngestRequest) => void) {
  return transact((requests) => {
    const request = requests.find((entry) => entry.id === id);
    if (!request) throw new Error("Request not found");
    change(request);
    request.updatedAt = new Date().toISOString();
    return request;
  });
}
export function ingestProgress(id: string, message: string) {
  return updateIngestRequest(id, (request) => {
    if (!["paused", "cancelled"].includes(request.status)) request.message = message;
    request.progress = [...request.progress, message].slice(-100);
  });
}
