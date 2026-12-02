import { runToolAcquisition } from './acquisition-worker';
import { runApprovedFallbacks } from './acquisition-fallbacks';
import { wakeConversation } from './conversation-store';
import { createHash } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildIngestCatalog } from "./ingest-catalog";
import { enqueueIngestSource, inspectIngestSource } from "./batch";
import { loadLibraryInventory } from "./library-inventory";
import { discoverIngestSources, resolveIngestRequest, searchSourcesFingerprint, type SearchCandidate } from "./torrent-search";
import { mediaFolder, planIngestFiles } from "./ingest-files";
import { catalogKey, requestIsComplete, type IngestRequest } from "./ingest-model";
import { reconcileIngest } from "./ingest-reconcile";
import { ingestProgress, listIngestRequests, updateIngestRequest, resumeStoredIngestRequest } from "./ingest-store";

import { nextSearchTask, syncSearchTasks, taskGaps, searchTaskLabel } from "./ingest-search-state";
import { ingestQueryCache } from "./ingest-query-cache";
import { researchIngestSources } from "./ingest-ai-research";
import { applyResearch } from "./ingest-research-model";

const root = () => process.env.BATCH_DIR || "/media/plex/.downloads/torrent-batch";
const retryMs = 30 * 60_000;
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
const controllers = new Map<string, AbortController>();
const managementHolds = new Map<string, number>();
/** Prevent a timer from starting new work while an HTTP management operation settles and edits a request. */
export function holdIngestRequestManagement(ids: string[]) {
  const unique = [...new Set(ids)];
  for (const id of unique) managementHolds.set(id, (managementHolds.get(id) || 0) + 1);
  let released = false;
  return () => { if (released) return; released = true; for (const id of unique) { const count = (managementHolds.get(id) || 1) - 1; if (count) managementHolds.set(id, count); else managementHolds.delete(id); } };
}
async function json(path: string, fallback: any) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw error; }
}

export async function runIngestRequestOnce(request: IngestRequest, signal: AbortSignal) {
  let progressWrites = Promise.resolve();
  const progress = (message: string) => { progressWrites = progressWrites.then(() => ingestProgress(request.id, message)).then(() => {}); };
  try {
    if (!request.approvedAt || ["paused", "cancelled"].includes(request.status) || signal.aborted) return;
    if (request.agent) { await runToolAcquisition(request, signal); return; }
    if (!request.works.length) {
      progress("Resolving the approved request into exact titles");
      let outline = request.outline;
      if (!outline) {
        if (request.aiPlanningAttemptedAt) throw new Error("AI planning did not finish. Automatic AI retries are disabled; use Retry AI planning to make another paid call.");
        request.aiPlanningAttemptedAt = new Date().toISOString();
        await updateIngestRequest(request.id, current => { current.aiPlanningAttemptedAt = request.aiPlanningAttemptedAt; });
        outline = await resolveIngestRequest(request.prompt, signal);
        request.outline = outline;
        await updateIngestRequest(request.id, current => { current.outline = outline; });
      }
      if (outline.unresolvedCriteria.length) throw new Error(`The request includes criteria Torplex cannot yet verify: ${outline.unresolvedCriteria.join("; ")}`);
      request.qualityProfile = outline.qualityProfile;
      progress("Building the episode checklist from the catalog");
      request.works = await buildIngestCatalog(outline.works, signal);
      if (!request.works.length) throw new Error("The request did not identify any supported titles");
      request.catalogUpdatedAt = new Date().toISOString();
    } else if (request.works.some((work) => !work.catalogComplete || work.allSeasons) && Date.now() - Date.parse(request.catalogUpdatedAt || "1970-01-01") > 3_600_000) {
      // Full-series approvals watch the same title for new seasons; explicit season requests retain their scope.
      request.works = await buildIngestCatalog(request.works, signal);
      request.catalogUpdatedAt = new Date().toISOString();
    }
    const [inventory, manifest, state] = await Promise.all([
      loadLibraryInventory(signal, request.qualityProfile),
      json(join(root(), "manifest.json"), { items: [] }),
      json(join(root(), "state.json"), { items: {} }),
    ]);
    if (inventory.warnings.length) throw new Error(`Cannot verify existing Plex coverage: ${inventory.warnings.join("; ")}`);
    // Completed queue records are not proof that their media is still on disk.
    for (const item of manifest.items) {
      if (!item.ingest || state.items[item.id]?.status !== "completed" || item.organize?.strategy !== "routeFiles") continue;
      const files = item.organize.files.filter((file: { relativeDestination: string }) => /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i.test(file.relativeDestination));
      const readable = await Promise.all(files.map(async (file: { relativeDestination: string }) => {
        try { await access(join(item.destination.path, file.relativeDestination)); return true; } catch { return false; }
      }));
      if (readable.some((value) => !value)) state.items[item.id] = { ...state.items[item.id], status: "failed" };
    }
    reconcileIngest(request, inventory.items, manifest.items, state.items);
    syncSearchTasks(request);
    await updateIngestRequest(request.id, (current) => {
      current.works = request.works; current.sources = request.sources; current.catalogUpdatedAt = request.catalogUpdatedAt;
      current.qualityProfile = request.qualityProfile; current.searchTasks = request.searchTasks;
      if (!["paused", "cancelled"].includes(current.status)) current.status = requestIsComplete(request.works) ? "complete" : "working";
    });
    if (requestIsComplete(request.works)) { progress("Complete: every requested title and episode is verified in Plex"); return; }
    if (signal.aborted) throw signal.reason;
    await researchIngestSources(request, progress, signal);
    if (signal.aborted) throw signal.reason;
    const task = nextSearchTask(request);
    const needsSearch = Boolean(task);
    if (needsSearch) {
      // Repeat a missed Plex refresh after a runner restart or temporary Plex outage.
      const verifying = new Set(request.works.filter((work) => work.units.some((unit) => unit.status === "verifying")).map((work) => work.type));
      for (const type of verifying) {
        const section = type === "movie" ? process.env.PLEX_MOVIE_SECTION_ID || "1" : process.env.PLEX_SHOW_SECTION_ID || "2";
        const url = `${(process.env.PLEX_URL || "http://127.0.0.1:32400").replace(/\/$/, "")}/library/sections/${encodeURIComponent(section)}/refresh`;
        const response = await fetch(url, { headers: { "X-Plex-Token": process.env.PLEX_TOKEN || "" }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
        if (!response.ok) throw new Error(`Plex refresh returned HTTP ${response.status}; verification will retry`);
        progress("Refreshing Plex to verify downloaded media against the episode checklist");
      }
      for (const work of request.works.filter(work => work.id === task!.workId)) {
        const missing = work.units.filter((unit) => unit.status === "missing");
        if (!missing.length) continue;
        const excluded = new Set(request.sources.filter((source) => state.items[source.queueId]?.status !== "failed"
          || Date.now() - Date.parse(source.addedAt) < 24 * 3_600_000).map((source) => source.sourceUrl));
        request.rejectedSources.filter((source) => Date.now() - Date.parse(source.at) < 24 * 3_600_000).forEach((source) => excluded.add(source.sourceUrl));
        const rejectSource = async (candidate: SearchCandidate, reason: string) => {
          excluded.add(candidate.sourceUrl);
          request.rejectedSources = [...request.rejectedSources.filter((source) => source.sourceUrl !== candidate.sourceUrl),
            { sourceUrl: candidate.sourceUrl, at: new Date().toISOString(), reason }].slice(-500);
          progressWrites = progressWrites.then(() => updateIngestRequest(request.id, (current) => {
            current.rejectedSources = request.rejectedSources;
          })).then(() => {});
          await progressWrites;
        };
        const resumed = task!.status === "searching";
        task!.status = "searching"; task!.attempts++; task!.lastAttemptAt = new Date().toISOString();
        await updateIngestRequest(request.id, current => { current.searchTasks = request.searchTasks; });
        progress(`${resumed ? "Resuming" : "Searching"} ${work.title}: ${searchTaskLabel(task!)} (saved search progress)`);
        const queryCache = await ingestQueryCache(request.id);
        const delivered = new Set<string>();
        const queueCandidates = async (candidates: SearchCandidate[]) => {
          for (const candidate of candidates) {
            const sourceKey = candidate.sourceUrl.match(/urn:btih:([a-z0-9]+)/i)?.[1]?.toLowerCase() || candidate.sourceUrl;
            if (delivered.has(sourceKey)) continue;
            delivered.add(sourceKey);
            if (signal.aborted) throw signal.reason;
            try {
              const metadata = await inspectIngestSource(candidate.sourceUrl, signal);
              const plan = planIngestFiles(work, metadata, { titleAccepted: candidate.aiMatch?.accepted === true && candidate.aiMatch.workId === work.id });
              const hash = createHash("sha256").update(candidate.sourceUrl).digest("hex").slice(0, 14);
              const attempt = request.sources.filter((source) => source.sourceUrl === candidate.sourceUrl).length + 1;
              const queueId = `ingest-${request.id.slice(-12)}-${hash}-${attempt}`;
              const base = work.type === "movie" ? process.env.MOVIES_DIR || "/media/plex/Movies" : process.env.TV_DIR || "/media/plex/TV Shows";
              const destination = join(base, mediaFolder(work));
              await mkdir(destination, { recursive: true });
              const item = await enqueueIngestSource({ id: queueId, requestId: request.id, workId: work.id, catalogKey: catalogKey(work),
                title: `${work.title}${work.year ? ` (${work.year})` : ""} · ${plan.unitKeys.join(", ")}`,
                mediaType: work.type, sourceUrl: candidate.sourceUrl, destinationPath: destination,
                approvedAt: request.approvedAt, unitKeys: plan.unitKeys, selectedFiles: plan.selectedFiles, routes: plan.routes }, signal);
              request.sources.push({ queueId: item.id, workId: work.id, sourceUrl: candidate.sourceUrl, unitKeys: plan.unitKeys, addedAt: new Date().toISOString() });
              work.units.filter((unit) => plan.unitKeys.includes(unit.key)).forEach((unit) => unit.status = "queued");
              await updateIngestRequest(request.id, (current) => { current.sources = request.sources; current.works = request.works; });
              progress(`${work.title}: queued ${plan.unitKeys.join(", ")}; downloads start automatically`);
            } catch (error) {
              if (signal.aborted) throw signal.reason;
              const reason = error instanceof Error ? error.message : String(error);
              await rejectSource(candidate, reason);
              progress(`${work.title}: source could not fill the catalog gap (${reason}); continuing`);
            }
          }
        };
        let queueWrites = Promise.resolve();
        const onVerified = (candidate: SearchCandidate) => {
          queueWrites = queueWrites.then(() => queueCandidates([candidate]));
          return queueWrites;
        };
        try {
          const gaps = taskGaps(work, task!).map(unit => ({ season: unit.season!, episode: unit.episode! }));
          const candidates = await discoverIngestSources(work, gaps, request.qualityProfile, excluded, progress, signal, task!.kind === "series", rejectSource,
            { mode: task!.kind, onVerified, query: async (key, search) => {
              const found = await queryCache.query(`${searchSourcesFingerprint()}:${key}`, search);
              const saved = request.aiResearch?.candidates.filter(candidate => candidate.workId === work.id) || [];
              return applyResearch([...new Map([...found.map(candidate => ({ ...candidate, workId: work.id })), ...saved].map(candidate => [candidate.sourceUrl, candidate])).values()], request.aiResearch);
            } });
          await queueWrites;
          await queueCandidates(candidates);
          task!.message = taskGaps(work, task!).length ? "No additional usable source found; will retry" : "Covered by verified sources";
        } catch (error) {
          await queueWrites;
          if (signal.aborted) throw signal.reason;
          task!.message = error instanceof Error ? error.message : String(error);
          progress(`${work.title} ${searchTaskLabel(task!)}: ${task!.message}; continuing with other gaps`);
        }
        task!.status = taskGaps(work, task!).length ? "waiting" : "done";
        task!.nextAttemptAt = new Date(Date.now() + retryMs).toISOString();
        await progressWrites;
        await updateIngestRequest(request.id, current => { current.searchTasks = request.searchTasks; });
      }
    }
    await progressWrites;
    await updateIngestRequest(request.id, (current) => {
      current.sources = request.sources; current.works = request.works; current.rejectedSources = request.rejectedSources.slice(-500);
      if (["paused", "cancelled"].includes(current.status)) return;
      const units = current.works.flatMap((work) => work.units);
      const outstanding = units.filter((unit) => unit.status !== "complete");
      const queued = outstanding.filter((unit) => ["queued", "downloading", "verifying"].includes(unit.status)).length;
      current.status = queued ? "working" : "waiting";
      current.searchTasks = request.searchTasks;
      const next = nextSearchTask(request);
      if (next) { current.status = "working"; current.nextAttemptAt = new Date().toISOString(); }
      else current.nextAttemptAt = request.searchTasks?.filter(task => task.status === "waiting").map(task => task.nextAttemptAt).sort()[0] || new Date(Date.now() + retryMs).toISOString();
      current.message = `${units.length - outstanding.length}/${units.length} verified in Plex; ${queued} queued, downloading, or verifying. ${outstanding.length - queued} still awaiting sources or release.`;
    });
  } finally { await progressWrites.catch(() => {}); }
}

export function pauseIngestRequest(id: string) {
  controllers.get(id)?.abort(new Error("Request paused"));
  return updateIngestRequest(id, (request) => { request.status = "paused"; request.message = "Paused. Already queued downloads continue in the download queue."; });
}
/** HTTP management waits for the current worker to release its in-memory request before mutating scope. */
export async function waitForIngestRequestIdle(id: string, signal?: AbortSignal, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (controllers.has(id)) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('AI work is still stopping. No removal was performed; please try again shortly.');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export function cancelIngestRequest(id: string) {
  controllers.get(id)?.abort(new Error("Request cancelled"));
  return updateIngestRequest(id, request => { request.status = "cancelled"; request.message = "Acquisition cancelled. Already queued downloads remain in the download queue."; });
}
export async function resumeIngestRequest(id: string) {
  const request = await resumeStoredIngestRequest(id);
  startIngestWorker();
  return request;
}
export async function retryIngestPlanning(id: string) {
  const request = await resumeStoredIngestRequest(id, true);
  startIngestWorker();
  return request;
}

async function tick() {
  if (running) return;
  running = true;
  try {
    await wakeConversation();
    // Saved, measured alternatives are deterministic maintenance, including while
    // AI is paused. Pending user messages and active AI always take priority.
    for (const request of await listIngestRequests()) {
      if (managementHolds.has(request.id) || !request.agent || request.supersededBy || request.status === 'cancelled') continue;
      const controller = new AbortController();
      controllers.set(request.id, controller);
      try { await runApprovedFallbacks(request, controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) console.error('Approved fallback maintenance failed', request.id, error instanceof Error ? error.message : String(error));
      } finally { controllers.delete(request.id); }
    }
    const requests = await listIngestRequests();
    const active = requests.some(request => !["paused", "complete", "cancelled", "settled"].includes(request.status));
    for (const request of requests) {
      if (managementHolds.has(request.id) || request.supersededBy || ["paused", "cancelled", "settled"].includes(request.status)) continue;
      if (request.agent && request.status === "complete") continue;
      if (request.status === "waiting" && Date.parse(request.nextAttemptAt) > Date.now()) continue;
      if (request.status === "complete" && (active || !request.works.some(work => work.allSeasons)
        || Date.now() - Date.parse(request.catalogUpdatedAt || request.updatedAt) < 86_400_000)) continue;
      if (!request.works.length && Date.parse(request.nextAttemptAt) > Date.now()) continue;
      const controller = new AbortController();
      controllers.set(request.id, controller);
      try { await runIngestRequestOnce(request, controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) await updateIngestRequest(request.id, (current) => {
          if (["paused", "cancelled"].includes(current.status)) return;
          const aiFailed = !current.works.length && current.aiPlanningAttemptedAt && !current.outline;
          current.status = aiFailed ? "paused" : "waiting"; current.message = error instanceof Error ? error.message : String(error);
          if (aiFailed) current.message += ". Automatic AI retries are disabled. Retry AI planning makes one new paid call.";
          current.nextAttemptAt = new Date(Date.now() + retryMs).toISOString();
        });
      } finally { controllers.delete(request.id); }
      if ((await listIngestRequests()).some(entry => entry.id === request.id && !["paused", "complete", "cancelled", "settled"].includes(entry.status))) break;
    }
  } finally {
    running = false;
    await wakeConversation();
    const ready = (await listIngestRequests()).some(request => !["paused", "complete", "cancelled", "settled"].includes(request.status)
      && !(request.status === "waiting" && Date.parse(request.nextAttemptAt) > Date.now())
      && (request.agent?.status === 'pending' || request.searchTasks?.some(task => ["pending", "searching"].includes(task.status))));
    timer = setTimeout(() => { timer = undefined; void tick().catch(console.error); }, ready ? 250 : 60_000);
    timer.unref?.();
  }
}
export function startIngestWorker() {
  if (process.env.TORPLEX_INGEST_WORKER === "false") return;
  if (running) return;
  if (timer) clearTimeout(timer);
  timer = undefined;
  void tick().catch(console.error);
}
