import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isWorkDismissed, manifestWorkKey } from '../../src/lib/manifest-dismissal';
import { catalogKey, type IngestRequest, type IngestWork } from '../../src/lib/server/ingest-model';
import { normalizeQualityProfile } from '../../src/lib/search-quality';

const root = await mkdtemp(join(tmpdir(), 'torplex-manifest-dismissal-'));
process.env.BATCH_DIR = root;
process.env.MEDIA_ROOT = root;
process.env.TORPLEX_INGEST_WORKER = 'false';
globalThis.fetch = (() => { throw new Error('Unexpected network request'); }) as unknown as typeof fetch;

const movie = (id: string, status: 'complete' | 'queued' = 'complete'): IngestWork => ({
  id, title: id, type: 'movie', year: 2020, searchQuery: id, notes: '', requiredSeasons: [], catalogComplete: true,
  units: [{ key: 'movie', title: id, status }],
});
const show: IngestWork = {
  ...movie('finished-show'), type: 'show', requiredSeasons: [1],
  units: [1, 2].map(episode => ({ key: `S01E0${episode}`, title: `Episode ${episode}`, season: 1, episode, status: 'complete' })),
};
const request: IngestRequest = {
  id: 'current', conversationId: 'same-conversation', prompt: 'Several downloads', status: 'working',
  approvedAt: '2026-10-25', createdAt: '2026-10-25', updatedAt: '2026-10-25', nextAttemptAt: '2026-10-25',
  qualityProfile: normalizeQualityProfile(undefined),
  works: [movie('already-in-plex'), movie('unfinished', 'queued'), show],
  sources: [{ queueId: 'still-running', workId: 'unfinished', sourceUrl: 'magnet:fixture', unitKeys: ['movie'], addedAt: '2026-10-25' }],
  rejectedSources: [], progress: ['Current work continues'], message: 'Working',
  agent: { status: 'running', calls: 1, toolCalls: 1, inputTokens: 1, outputTokens: 1, manifestSealed: true, unresolvedCriteria: [] },
};

try {
  const requests = [request,
    { ...structuredClone(request), id: 'cancelled', status: 'cancelled', works: [movie('cancelled-movie')] },
    { ...structuredClone(request), id: 'superseded', supersededBy: request.id, works: [movie('superseded-movie')] },
  ];
  await writeFile(join(root, 'ingest-requests.json'), JSON.stringify({ version: 1, requests }));
  await mkdir(join(root, 'Movies'));
  const protectedFiles = {
    'Movies/retained.mkv': 'original library media',
    'manifest.json': JSON.stringify({ items: [{ id: 'still-running' }] }),
    'state.json': JSON.stringify({ items: { 'still-running': { status: 'active' } } }),
  };
  for (const [file, contents] of Object.entries(protectedFiles)) await writeFile(join(root, file), contents);
  const { clearCompletedIngestWorks, listIngestRequests, updateIngestRequest } = await import('../../src/lib/server/ingest-store');
  const current = async () => (await listIngestRequests()).find(entry => entry.id === request.id)!;
  const staleAgentSnapshot = structuredClone(await current());

  const cleared = await clearCompletedIngestWorks({ requestId: request.id, workId: 'already-in-plex' });
  assert.equal(cleared.cleared, 1, 'a Plex-existing work can clear without any transfer');
  assert.deepEqual(cleared.works, [{ requestId: request.id, workId: 'already-in-plex', catalogKey: catalogKey(request.works[0]) }]);
  let saved = await current();
  assert.equal(isWorkDismissed(saved, saved.works[0]), true);
  assert.equal(isWorkDismissed(saved, saved.works[1]), false);
  assert.equal(saved.status, 'working');
  assert.equal(saved.agent?.status, 'running');
  assert.equal(saved.conversationId, request.conversationId);
  assert.deepEqual(saved.works, request.works);
  assert.deepEqual(saved.sources, request.sources);
  assert.equal((await clearCompletedIngestWorks({ requestId: request.id, workId: 'already-in-plex' })).cleared, 0);
  await assert.rejects(clearCompletedIngestWorks({ requestId: request.id, workId: 'unfinished' }), /Only complete/);
  await assert.rejects(clearCompletedIngestWorks({ requestId: request.id, workId: 'unknown' }), /Work not found/);
  await assert.rejects(clearCompletedIngestWorks({ requestId: 'cancelled', workId: 'cancelled-movie' }), /Request not found/);

  // A concurrent AI checkpoint replaces the work objects, but must not undo clearing.
  const { persistAcquisition } = await import('../../src/lib/server/acquisition-sync');
  await persistAcquisition(staleAgentSnapshot);
  saved = await current();
  assert.equal(isWorkDismissed(saved, saved.works[0]), true);
  assert.equal((await clearCompletedIngestWorks()).cleared, 1, 'bulk clears the remaining completed show only');
  saved = await current();
  assert.equal(isWorkDismissed(saved, saved.works[2]), true);
  assert.equal((await clearCompletedIngestWorks()).cleared, 0);
  assert.deepEqual((await listIngestRequests()).find(entry => entry.id === 'cancelled')?.dismissedWorks, undefined);
  assert.deepEqual((await listIngestRequests()).find(entry => entry.id === 'superseded')?.dismissedWorks, undefined);

  // Disk reload and a regenerated work ID keep the same catalog dismissal.
  const persisted = JSON.parse(await readFile(join(root, 'ingest-requests.json'), 'utf8')).requests[0] as IngestRequest;
  const regenerated = { ...persisted.works[0], id: 'regenerated-catalog-id' };
  assert.equal(isWorkDismissed(persisted, regenerated), true);
  assert.equal(manifestWorkKey({ ...regenerated, title: 'Already In Plex' }), catalogKey(regenerated));
  const expanded = structuredClone(persisted.works[2]);
  expanded.units.push({ key: 'S02E01', title: 'New episode', season: 2, episode: 1, status: 'complete' });
  assert.equal(isWorkDismissed(persisted, expanded), false, 'new units are visible even if already in Plex');
  const incomplete = structuredClone(persisted.works[2]);
  incomplete.units[0].status = 'missing';
  assert.equal(isWorkDismissed(persisted, incomplete), false, 'incomplete units are not hidden');
  assert.equal(isWorkDismissed(persisted, { ...persisted.works[2], catalogComplete: false }), false);
  assert.equal(isWorkDismissed(persisted, { ...persisted.works[2], units: [] }), false);
  await updateIngestRequest(request.id, current => { current.works[2] = expanded; });
  assert.equal((await clearCompletedIngestWorks({ requestId: request.id, workId: expanded.id })).cleared, 1);
  saved = await current();
  assert.equal(isWorkDismissed(saved, saved.works[2]), true);

  for (const [file, contents] of Object.entries(protectedFiles)) {
    assert.equal(await readFile(join(root, file), 'utf8'), contents, `${file} must remain untouched`);
  }
  console.log('PASS: durable manifest dismissal');
} finally {
  await rm(root, { recursive: true, force: true });
}
