import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, lstat, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { requestDownloadControl, waitForDownloadControl, transferIsHeld } from './acquisition-transfer-control';
import { listIngestRequests, updateIngestRequest } from './ingest-store';
import { catalogKey, type IngestRequest, type IngestWork } from './ingest-model';
import { withManifestLock } from './manifest-lock';

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; items?: Schema; maxLength?: number; maxItems?: number };
const text: Schema = { type: 'string', maxLength: 2000 };
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const tool = (name: string, description: string, properties: Record<string, Schema>) => ({ type: 'function' as const, name, description, strict: true, parameters: object(properties) });
export const torplexManagementTools = [
  tool('get_torplex_status', 'Read Torplex request and queue state without changing anything. For live transfer rates and peers use get_downloads.', {}),
  tool('forget_work', 'Stop tracking one exact saved movie/show across all acquisitions with the same catalog identity, preventing its automatic reacquisition. Returns all associated queue IDs before withdrawing scope. Removes related presentation definitions but preserves every file and Plex entry. When abandoning a title entirely, call this first, then remove_download for returned queue IDs, then use Plex/media tools to delete explicitly requested library media. Unrelated works and the conversation are preserved.', { requestId: text, workId: text, reason: text }),
  tool('detach_presentation', 'Release an existing custom-show presentation from Torplex automation before editing it directly through Plex/media tools. Removes only its saved automation definitions across matching requests; preserves all Plex metadata, watch state, files, aliases and normal source media. This is unnecessary for a hand-built show that Torplex never managed.', { requestId: text, presentationId: text, reason: text }),
  tool('purge_work_probes', 'Delete retained trial-download bytes proven to belong to a work already withdrawn by forget_work. Preserves probes shared with remaining catalog works or adopted by unrelated downloads. Returns any skipped data with its reason.', { requestId: text, workId: text, reason: text }),
  tool('remove_download', 'Permanently remove a queue entry and its partial download, log and torrent descriptor. Waits for the runner to stop active work first; refuses an active import or handoff. Does not delete imported Plex media. Replay is safe. When abandoning an entire title, forget_work first prevents future acquisition of its missing entries.', { queueId: text, reason: text }),
  tool('reorder_downloads', 'Change the priority order of all currently active/pending queue entries. Supply every current active/pending ID exactly once. Existing runner/import protections apply.', { queueIds: { type: 'array', items: text, maxItems: 1000 }, reason: text }),
];

export type TorplexManagementContext = { request: IngestRequest; signal: AbortSignal; progress?: (message: string) => Promise<void>; toolCallId?: string };
const base = () => process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch';
const operations = () => join(base(), 'management-operations');
const safeId = (value: unknown) => { if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,199}$/i.test(value)) throw new Error('Choose an exact saved identifier'); return value; };
const reason = (value: unknown) => { if (typeof value !== 'string' || value.trim().length < 3 || value.length > 2000) throw new Error('Describe the requested management action'); return value.trim(); };
async function read<T>(path: string, fallback: T): Promise<T> { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; } }
async function atomic(path: string, value: unknown) { const temp = `${path}.${randomUUID()}.tmp`; await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); await rename(temp, path); }
async function queueSnapshot() { return { manifest: await read<any>(join(base(), 'manifest.json'), { items: [] }), state: await read<any>(join(base(), 'state.json'), { items: {} }) }; }

type Receipt = { version: 1; name: string; arguments: string; requestId: string; startedAt: string; finishedAt?: string; plan: any; result?: any; lastError?: string };
async function managedMutation<T>(name: string, args: unknown, ctx: TorplexManagementContext, prepare: () => Promise<any>, apply: (plan: any) => Promise<T>): Promise<T> {
  if (!ctx.toolCallId?.trim()) throw new Error('A durable tool call identifier is required for this mutation');
  const id = createHash('sha256').update(`${ctx.request.id}:${ctx.toolCallId}`).digest('hex');
  await mkdir(operations(), { recursive: true, mode: 0o700 });
  const path = join(operations(), `${id}.json`);
  return withManifestLock(operations(), async () => {
    ctx.signal.throwIfAborted();
    let receipt = await read<Receipt | null>(path, null);
    const encoded = JSON.stringify(args);
    if (receipt && (receipt.name !== name || receipt.arguments !== encoded || receipt.requestId !== ctx.request.id)) throw new Error('Management call identity was reused with different arguments');
    if (receipt?.result !== undefined) return receipt.result as T;
    if (!receipt) {
      receipt = { version: 1, name, arguments: encoded, requestId: ctx.request.id, startedAt: new Date().toISOString(), plan: await prepare() };
      await atomic(path, receipt);
    }
    try {
      const result = await apply(receipt.plan);
      receipt.result = result; receipt.finishedAt = new Date().toISOString(); delete receipt.lastError;
      await atomic(path, receipt); return result;
    } catch (error) {
      receipt.lastError = error instanceof Error ? error.message : String(error); await atomic(path, receipt); throw error;
    }
  });
}

type ForgottenIdentity = Pick<IngestWork, 'title' | 'year' | 'type'>;
type ForgetPlan = { identity: ForgottenIdentity; catalogKey: string; queueIds: string[]; queueArtifacts: Array<{queueId:string;torrentFile?:string}>; probeFingerprints: string[]; matches: Array<{ requestId: string; workIds: string[] }>; presentationTitles: string[]; libraryDirectories: string[] };
function withdraw(request: IngestRequest, key: string) {
  const ids = new Set(request.works.filter(work => catalogKey(work) === key).map(work => work.id));
  request.works = request.works.filter(work => !ids.has(work.id));
  request.sources = request.sources.filter(source => !ids.has(source.workId));
  request.searchTasks = request.searchTasks?.filter(task => !ids.has(task.workId));
  if (request.outline) request.outline.works = request.outline.works.filter(work => catalogKey(work) !== key);
  if (request.aiResearch) {
    request.aiResearch.candidates = (request.aiResearch.candidates || []).filter(candidate => !ids.has(candidate.workId));
    request.aiResearch.judgments = Object.fromEntries(Object.entries(request.aiResearch.judgments || {}).filter(([, judgment]) => !ids.has(judgment.workId)));
  }
  request.presentations = request.presentations?.map(presentation => ({ ...presentation, entries: presentation.entries.filter(entry => !ids.has(entry.workId)) })).filter(presentation => presentation.entries.length);
  if (request.dismissedWorks) delete request.dismissedWorks[key];
  if (request.agent && !request.works.length) request.agent.manifestSealed = true;
  return ids;
}
export async function forgetWork(args: { requestId: string; workId: string; reason: string }, ctx: TorplexManagementContext) {
  safeId(args.requestId); safeId(args.workId); reason(args.reason);
  const result = await managedMutation('forget_work', args, ctx, async (): Promise<ForgetPlan> => {
    const requests = await listIngestRequests();
    const selected = requests.find(request => request.id === args.requestId)?.works.find(work => work.id === args.workId);
    if (!selected) throw new Error('Work not found; inspect the saved requests and use its exact IDs');
    const key = catalogKey(selected);
    const matches = requests.map(request => ({ requestId: request.id, workIds: request.works.filter(work => catalogKey(work) === key).map(work => work.id) })).filter(match => match.workIds.length);
    const queue = await queueSnapshot();
    const queueIds = new Set<string>();
    const directories = new Set<string>();
    for (const request of requests) {
      const match = matches.find(match => match.requestId === request.id);
      if (match) for (const source of request.sources) if (match.workIds.includes(source.workId)) queueIds.add(source.queueId);
    }
    for (const item of queue.manifest.items) {
      const linked = item.ingest?.catalogKey === key || matches.some(match => item.ingest?.requestId === match.requestId && match.workIds.includes(item.ingest?.workId));
      if (linked || queueIds.has(item.id)) { queueIds.add(item.id); if (typeof item.destination?.path === 'string') directories.add(item.destination.path); }
    }
    const probeFingerprints = new Set<string>();
    for (const match of matches) {
      const journal = await read<any>(join(base(), 'agent-sessions', `${safeId(match.requestId)}.json`), null);
      for (const [id, probe] of Object.entries(journal?.probes || {})) if (match.workIds.includes(journal?.candidates?.[id]?.workId) && /^[a-f0-9]{64}$/.test((probe as any)?.fingerprint)) probeFingerprints.add((probe as any).fingerprint);
    }
    const queueArtifacts = queue.manifest.items.filter((item:any) => queueIds.has(item.id)).map((item:any) => ({queueId:item.id,...(typeof item.torrentFile==='string'&&basename(item.torrentFile)===item.torrentFile?{torrentFile:item.torrentFile}:{})}));
    const presentationTitles = requests.flatMap(request => {
      const ids = matches.find(match => match.requestId === request.id)?.workIds || [];
      return (request.presentations || []).filter(presentation => presentation.entries.some(entry => ids.includes(entry.workId))).map(presentation => presentation.title);
    });
    return { identity: { title: selected.title, year: selected.year, type: selected.type }, catalogKey: key, queueIds: [...queueIds], queueArtifacts, probeFingerprints:[...probeFingerprints], matches, presentationTitles: [...new Set(presentationTitles)], libraryDirectories: [...directories] };
  }, async (plan: ForgetPlan) => {
    await ctx.progress?.(`Removing ${plan.identity.title} from acquisition scope`);
    // Update every matching request, including adopted/superseded histories, so a later adoption cannot restore the removed goal.
    for (const request of await listIngestRequests()) {
      ctx.signal.throwIfAborted();
      if (!request.works.some(work => catalogKey(work) === plan.catalogKey)) continue;
      await updateIngestRequest(request.id, current => { withdraw(current, plan.catalogKey); (current.progress ||= []).push(`Removed from acquisition scope: ${plan.identity.title}. ${args.reason}`); if (current.id !== ctx.request.id && !current.works.length) { current.status = 'cancelled'; if (current.agent) current.agent.status = 'paused'; current.message = 'All acquisition scope was intentionally removed.'; } });
    }
    withdraw(ctx.request, plan.catalogKey);
    const withdrawn = await read<any>(join(operations(), 'withdrawn.json'), { works:{}, downloads:{} });
    for (const match of plan.matches) for (const workId of match.workIds) withdrawn.works[`${match.requestId}:${workId}`] = plan;
    for (const queueId of plan.queueIds) withdrawn.downloads[queueId] = {catalogKey:plan.catalogKey,title:plan.identity.title,...plan.queueArtifacts?.find(artifact=>artifact.queueId===queueId)};
    await atomic(join(operations(), 'withdrawn.json'), withdrawn);
    const fallbackRoot = join(base(), 'approved-fallbacks');
    await withManifestLock(fallbackRoot, async () => {
      for (const match of plan.matches) {
        const file = join(fallbackRoot, `${safeId(match.requestId)}.json`);
        const saved = await read<any>(file, null); if (!saved) continue;
        let changed = false;
        for (const fallback of saved.plans || []) if (fallback.catalogKey === plan.catalogKey || match.workIds.includes(fallback.workId)) {
          fallback.status = 'disabled'; fallback.message = `Acquisition scope removed: ${args.reason}`; changed = true;
        }
        if (changed) await atomic(file, saved);
      }
    });
    return { forgotten: true, ...plan, filesDeleted: false, plexMediaPreserved: true, note: 'Tracking is withdrawn. Remove the returned downloads and explicitly requested Plex/media files separately; imported and partial files have not been deleted by this operation.' };
  });
  // Replaying a completed receipt must also update the caller's in-memory workspace before its next checkpoint.
  withdraw(ctx.request, result.catalogKey);
  return result;
}

export async function detachPresentation(args: { requestId: string; presentationId: string; reason: string }, ctx: TorplexManagementContext) {
  safeId(args.requestId); safeId(args.presentationId); reason(args.reason);
  const result = await managedMutation('detach_presentation', args, ctx, async () => {
    const request = (await listIngestRequests()).find(request => request.id === args.requestId);
    const presentation = request?.presentations?.find(presentation => presentation.id === args.presentationId);
    if (!presentation) throw new Error('Managed presentation not found; hand-built Plex shows already have no Torplex automation to detach');
    return { presentation: structuredClone(presentation), requestId: args.requestId };
  }, async (plan: any) => {
    for (const request of await listIngestRequests()) {
      ctx.signal.throwIfAborted();
      if (!request.presentations?.some(presentation => presentation.id === plan.presentation.id && presentation.title === plan.presentation.title)) continue;
      await updateIngestRequest(request.id, current => {
        current.presentations = current.presentations?.filter(presentation => presentation.id !== plan.presentation.id || presentation.title !== plan.presentation.title);
        (current.progress ||= []).push(`Released presentation from automation: ${plan.presentation.title}. ${args.reason}`);
      });
    }
    return { detached: true, presentationId: plan.presentation.id, title: plan.presentation.title, filesPreserved: true, plexMetadataPreserved: true, note: 'The custom show is now managed directly. Plex/media operations can edit its existing entries without Torplex reapplying the old definition.' };
  });
  ctx.request.presentations = ctx.request.presentations?.filter(presentation => presentation.id !== result.presentationId || presentation.title !== result.title);
  return result;
}

export async function removeManagedDownload(args: { queueId: string; reason: string }, ctx: TorplexManagementContext) {
  safeId(args.queueId); reason(args.reason);
  return managedMutation('remove_download', args, ctx, async () => {
    const { manifest, state } = await queueSnapshot();
    const item = manifest.items.find((item: any) => item.id === args.queueId);
    if (!item) return { queueId: args.queueId, alreadyRemoved: true };
    const s = state.items?.[args.queueId] || {};
    if (s.status === 'organizing' || s.importStartedAt) throw new Error('This item is importing or recovering an import; wait for that operation before removal');
    return { queueId: args.queueId, title: item.title, importedMediaPreserved: true };
  }, async (plan: any) => {
    ctx.signal.throwIfAborted();
    const { manifest, state } = await queueSnapshot();
    if (!manifest.items.some((item: any) => item.id === args.queueId)) return purgeWithdrawnArtifacts(args.queueId, ctx);
    const s = state.items?.[args.queueId] || {};
    if (s.status === 'organizing' || s.importStartedAt) throw new Error('This item began an import; no partial files were deleted');
    const removalHold = await read<any>(join(base(), 'control', 'hold', args.queueId), null);
    const alreadyRemovedHold = removalHold?.kind === 'operator-remove';
    const alreadyCancelled = s.status === 'failed' && Boolean(s.cancelledAt) && !transferIsHeld(base(), args.queueId);
    if (s.status !== 'completed' && !alreadyCancelled && !alreadyRemovedHold) {
      // The runner owns live process and state transitions. Its acknowledgement precedes artifact deletion.
      const command = await requestDownloadControl(base(), args.queueId, 'cancel', args.reason, `management-remove:${ctx.request.id}:${ctx.toolCallId}`);
      await waitForDownloadControl(base(), command, ctx.signal);
    }
    ctx.signal.throwIfAborted();
    if (transferIsHeld(base(), args.queueId) && !alreadyRemovedHold) throw new Error('This transfer is still held by another operation; nothing was deleted');
    const { removeTorrentItem } = await import('./batch');
    const result = await removeTorrentItem(args.queueId);
    return { removed: true, alreadyRemoved: false, queueId: args.queueId, title: plan.title, partialFilesDeleted: true, remainingData: false, importedMediaPreserved: true, killedProcesses: result.killedPids.length };
  });
}

export async function executeTorplexManagement(name: string, args: any, ctx: TorplexManagementContext): Promise<{ handled: boolean; result?: unknown }> {
  if (!torplexManagementTools.some(tool => tool.name === name)) return { handled: false };
  ctx.signal.throwIfAborted();
  if (name === 'purge_work_probes') return { handled:true, result:await purgeWorkProbes(args,ctx) };
  if (name === 'detach_presentation') return { handled: true, result: await detachPresentation(args, ctx) };
  if (name === 'forget_work') return { handled: true, result: await forgetWork(args, ctx) };
  if (name === 'remove_download') return { handled: true, result: await removeManagedDownload(args, ctx) };
  if (name === 'reorder_downloads') {
    reason(args.reason);
    return { handled: true, result: await managedMutation(name, args, ctx, async () => ({ queueIds: args.queueIds }), async () => (await import('./batch')).reorderQueueItems(args.queueIds)) };
  }
  const [requests, queue] = await Promise.all([listIngestRequests(), queueSnapshot()]);
  return { handled: true, result: {
    requests: requests.filter(request => !request.supersededBy && request.status !== 'cancelled').map(request => ({ id: request.id, status: request.status, aiStatus: request.agent?.status, works: request.works.map(work => ({ id: work.id, title: work.title, year: work.year, type: work.type })), presentations: request.presentations?.map(presentation => ({ id: presentation.id, title: presentation.title })) })),
    queue: queue.manifest.items.map((item: any) => ({ queueId: item.id, title: item.title, status: queue.state.items?.[item.id]?.status || 'pending', importInProgress: Boolean(queue.state.items?.[item.id]?.importStartedAt), held: transferIsHeld(base(), item.id) })),
  } };
}

async function managedDirectory(relative: string) {
  const root = await realpath(base());
  const directory = join(base(), relative);
  const details = await lstat(directory).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
  if (!details) return null;
  if (!details.isDirectory() || details.isSymbolicLink() || await realpath(directory) !== join(root, relative)) throw new Error('Managed artifact directory is not an ordinary contained directory');
  return directory;
}
async function purgeWithdrawnArtifacts(queueId: string, ctx: TorplexManagementContext) {
  const withdrawn = await read<any>(join(operations(), 'withdrawn.json'), { downloads: {} });
  const proof = withdrawn.downloads[queueId];
  const staging = await managedDirectory('staging');
  const remainingData = staging ? Boolean(await lstat(join(staging, queueId)).catch(() => null)) : false;
  if (!proof) return { removed: !remainingData, queueEntryAbsent: true, alreadyRemoved: true, queueId, importedMediaPreserved: true, remainingData, note: remainingData ? 'The queue is absent but unproven partial data remains. Withdraw its exact saved work first, or inspect the media files before deleting them.' : 'No queue entry or partial staging data exists.' };
  return withManifestLock(base(), async () => {
    ctx.signal.throwIfAborted();
    const { manifest, state } = await queueSnapshot();
    const holdPath = join(base(), 'control', 'hold', queueId);
    const hold = await read<any>(holdPath, null);
    if (manifest.items.some((item: any) => item.id === queueId) || hold && hold.kind !== 'operator-remove' || state.items?.[queueId]?.status === 'organizing' || state.items?.[queueId]?.importStartedAt) throw new Error('The withdrawn download is still importing or held; no orphaned data was deleted');
    // Retain this stop marker even when only orphaned files remain: the old runner can
    // still have the deleted item in its cached scheduler snapshot.
    await mkdir(join(base(), 'control', 'hold'), { recursive: true });
    if (!hold) await atomic(holdPath, { kind:'operator-remove', operation:`remove-${randomUUID()}`, removedAt:new Date().toISOString() });
    const processes = Bun.spawnSync(['ps', '-eo', 'args=']);
    if (processes.exitCode !== 0) throw new Error('Cannot verify that the withdrawn download has stopped');
    if (staging && processes.stdout.toString().split('\n').some(line => line.includes('aria2c') && (line.includes(`--dir=${join(staging, queueId)} `) || line.endsWith(`--dir=${join(staging, queueId)}`) || line.includes(join(staging, queueId) + '/')))) throw new Error('An orphaned download process still owns this data; stop it before removing files');
    state.items ||= {};
    const removedAt = new Date().toISOString();
    state.items[queueId] = {status:'failed',cancelledAt:removedAt,removedAt,error:'Intentionally removed from Torplex'};
    if (state.currentItemId === queueId) state.currentItemId = null;
    await atomic(join(base(), 'state.json'), state);
    if (staging) await rm(join(staging, queueId), { recursive: true, force: true });
    const logs = await managedDirectory('logs'); if (logs) await rm(join(logs, `${queueId}.log`), { force: true });
    const torrents = await managedDirectory('torrents');
    if (torrents && typeof proof.torrentFile === 'string' && basename(proof.torrentFile) === proof.torrentFile) await rm(join(torrents, proof.torrentFile), { force: true });
    return { removed: true, alreadyRemoved: true, queueId, partialFilesDeleted: remainingData, remainingData: false, importedMediaPreserved: true };
  });
}
export async function purgeWorkProbes(args: { requestId: string; workId: string; reason: string }, ctx: TorplexManagementContext) {
  safeId(args.requestId); safeId(args.workId); reason(args.reason);
  return managedMutation('purge_work_probes', args, ctx, async () => {
    const withdrawn = await read<any>(join(operations(), 'withdrawn.json'), { works: {} });
    const plan = withdrawn.works[`${args.requestId}:${args.workId}`];
    if (!plan) throw new Error('Withdraw this exact saved work with forget_work before purging its trials');
    return plan as ForgetPlan;
  }, async (plan: ForgetPlan) => {
    const directory = await managedDirectory('source-probes');
    if (!directory) return { purged: [], skipped: [], mediaPreserved: true };
    const shared = new Set<string>();
    for (const request of await listIngestRequests()) {
      const ids = new Set(request.works.map(work => work.id));
      const journal = await read<any>(join(base(), 'agent-sessions', `${safeId(request.id)}.json`), null);
      for (const [id, probe] of Object.entries(journal?.probes || {})) if (ids.has(journal?.candidates?.[id]?.workId)) shared.add((probe as any)?.fingerprint);
    }
    const purged: string[] = []; const skipped: Array<{ fingerprint: string; reason: string }> = [];
    for (const fingerprint of plan.probeFingerprints || []) {
      ctx.signal.throwIfAborted();
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Invalid saved probe identity');
      if (shared.has(fingerprint)) { skipped.push({ fingerprint, reason: 'A remaining work still references this trial' }); continue; }
      const probeDir = await managedDirectory(join('source-probes', fingerprint)); if (!probeDir) continue;
      await withManifestLock(probeDir, async () => {
        const result = await read<any>(join(probeDir, 'result.json'), null);
        const owner = result?.adoptedBy || result?.adoptingBy;
        if (owner && !plan.queueIds.includes(owner)) { skipped.push({ fingerprint, reason: 'An unrelated download owns this trial' }); return; }
        // Keep the lock directory itself until its owner releases it; only retained trial artifacts are removed.
        for (const entry of await readdir(probeDir)) if (entry !== 'manifest.lock') await rm(join(probeDir, entry), { recursive: true, force: true });
        purged.push(fingerprint);
      });
    }
    return { purged, skipped, mediaPreserved: true };
  });
}
