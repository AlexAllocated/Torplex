import type { IngestRequest, IngestWork, IngestUnit } from './server/ingest-model';
export type QueueState = 'queued' | 'paused' | 'held';
export type AcquisitionTransfer = { id: string; status: string; queueState?: QueueState; queueReason?: string; progress?: { percent?: number; rate?: string; eta?: string; phase?: string }; error?: string; ingest?: { requestId: string; workId: string; unitKeys: string[] } };
export function transferQueueState(transfer: AcquisitionTransfer): QueueState | undefined {
  return transfer.status === 'pending' ? transfer.queueState || 'queued' : undefined;
}
export function queueLabel(state: QueueState) { return { queued: 'Queued', paused: 'Paused', held: 'On hold' }[state]; }
export function queueDetail(state: QueueState) { return { queued: 'Waiting for an available download slot', paused: 'Paused by request', held: 'Waiting for a download change to finish' }[state]; }
type EpisodeView = { label: string; status: IngestUnit['status'] | 'searching' | 'paused' | 'held'; percent?: number; rate?: string; eta?: string; detail?: string };
export function episodeView(request: IngestRequest, work: IngestWork, unit: IngestUnit, transfers: AcquisitionTransfer[]): EpisodeView {
  if (unit.status === 'complete') return { label: 'In Plex', status: 'complete', percent: 100 };
  const ids = new Set(request.sources.filter(source => source.workId === work.id && source.unitKeys.includes(unit.key)).map(source => source.queueId));
  const matches = transfers.filter(transfer => ids.has(transfer.id) || (transfer.ingest?.requestId === request.id && transfer.ingest.workId === work.id && transfer.ingest.unitKeys.includes(unit.key)));
  const transfer = matches.find(transfer => ['active','organizing'].includes(transfer.status)) || matches.find(transfer => transferQueueState(transfer) === 'queued') || matches.find(transfer => transfer.status === 'pending') || [...matches].reverse().find(transfer => transfer.status === 'completed');
  if (transfer) {
    const waiting = transferQueueState(transfer);
    if (waiting) return { label: queueLabel(waiting), status: waiting, percent: Number(transfer.progress?.percent || 0), detail: transfer.queueReason || queueDetail(waiting) };
    const verifying = ['completed','organizing'].includes(transfer.status) || transfer.progress?.phase === 'verifying';
    return { label: verifying ? 'Verifying in Plex' : transfer.status === 'active' ? 'Downloading' : 'Queued', status: verifying ? 'verifying' : transfer.status === 'active' ? 'downloading' : 'queued',
      percent: Number(transfer.progress?.percent || 0), rate: transfer.progress?.rate, eta: transfer.progress?.eta };
  }
  if (unit.status === 'unresolved') return { label: 'Unresolved', status: 'unresolved' };
  if (unit.status === 'unaired') return { label: 'Awaiting release', status: 'unaired' };
  const task = request.searchTasks?.find(task => task.status === 'searching' && task.workId === work.id && (task.season === undefined || task.season === unit.season) && (task.episode === undefined || task.episode === unit.episode));
  if (task && request.status !== 'paused') return { label: task.kind === 'episode' ? 'Checking sources' : 'Searching packs', status: 'searching' };
  if (matches.some(transfer => transfer.status === 'failed')) return { label: 'Waiting for another source', status: 'missing' };
  const labels = { unresolved: 'Unresolved', missing: 'Waiting for a valid source', unaired: 'Awaiting release', queued: 'Queued', downloading: 'Downloading', verifying: 'Verifying in Plex', complete: 'In Plex' };
  return { label: request.status === 'paused' && unit.status === 'missing' ? 'Search paused' : labels[unit.status], status: unit.status };
}

/** Keep shared packs unique, and use queue IDs for the same glyphs as the tactical map. */
export function manifestView(request: IngestRequest, work: IngestWork, units: IngestUnit[], transfers: AcquisitionTransfer[]) {
  const keys = new Set(units.map(unit => unit.key));
  const ids = new Set(request.sources.filter(source => source.workId === work.id && source.unitKeys.some(key => keys.has(key))).map(source => source.queueId));
  const linked = transfers.filter(transfer => ids.has(transfer.id) || transfer.ingest?.requestId === request.id && transfer.ingest.workId === work.id && transfer.ingest.unitKeys.some(key => keys.has(key)));
  const views = units.map(unit => episodeView(request, work, unit, transfers));
  const complete = views.filter(view => view.status === 'complete').length;
  const active = linked.filter(transfer => transfer.status === 'active');
  const downloading = views.filter(view => view.status === 'downloading').length;
  const queued = views.filter(view => view.status === 'queued').length;
  const paused = views.filter(view => view.status === 'paused').length;
  const held = views.filter(view => view.status === 'held').length;
  const searching = views.some(view => view.status === 'searching');
  const unresolved = views.filter(view => view.status === 'unresolved').length;
  const waiting = views.filter(view => ['missing','searching'].includes(view.status)).length;
  const unaired = views.filter(view => view.status === 'unaired').length;
  // Parent rows describe the work still needed for every member. A running
  // transfer must not hide an unfinished guide or an episode without a source.
  const summary = !work.catalogComplete || !units.length ? { status: 'pending', label: 'Guide incomplete' }
    : unresolved ? { status: 'failed', label: 'Unresolved' }
    : searching ? { status: 'searching', label: 'Searching' }
    : waiting ? { status: 'pending', label: request.status === 'paused' ? 'Search paused' : 'Finding sources' }
    : unaired ? { status: 'pending', label: 'Awaiting release' }
    : complete === units.length ? { status: 'completed', label: 'In Plex' }
    : downloading ? { status: 'active', label: 'Downloading' }
    : views.some(view => view.status === 'verifying') ? { status: 'organizing', label: 'Verifying' }
    : queued ? { status: 'queued', label: 'Queued' }
    : held ? { status: 'held', label: 'On hold' }
    : paused ? { status: 'paused', label: 'Paused' }
    : { status: 'pending', label: 'Finding sources' };
  return { linked, active, complete, downloading, queued, paused, held, ...summary,
    unresolved, waiting, unaired, percent: units.length ? complete / units.length * 100 : 0 };
}
