import type { IngestRequest, IngestWork } from './server/ingest-model';

export function manifestWorkKey(work: Pick<IngestWork, 'title' | 'year' | 'type'>) {
  return `${work.type}:${work.title.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()}:${work.year ?? ''}`;
}

export function workIsComplete(work: IngestWork) {
  return work.catalogComplete && work.units.length > 0 && work.units.every(unit => unit.status === 'complete');
}

/** Clearing is presentation state. New scope or unfinished work remains visible. */
export function isWorkDismissed(request: Pick<IngestRequest, 'dismissedWorks'>, work: IngestWork) {
  const dismissal = request.dismissedWorks?.[manifestWorkKey(work)];
  if (!dismissal || !workIsComplete(work)) return false;
  const clearedKeys = new Set(dismissal.unitKeys);
  return work.units.every(unit => clearedKeys.has(unit.key));
}
