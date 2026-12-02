import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IngestWork } from '../../src/lib/server/ingest-model';

type Bencoded = string | number | Uint8Array | Bencoded[] | { [key: string]: Bencoded };
function bencode(value: Bencoded): Buffer {
  if (typeof value === 'number') return Buffer.from(`i${value}e`);
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  return Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort().flatMap(key => [bencode(key), bencode(value[key])]), Buffer.from('e')]);
}

const root = await mkdtemp(join(tmpdir(), 'torplex-prowlarr-intake-'));
const batchRoot = join(root, 'batch');
const mediaRoot = join(root, 'media');
const apiKey = 'fixture-prowlarr-api-key';
const downloadToken = 'fixture-private-download-token';
const sourceFiles = [
  { path: ['Halloween.Baking.Championship.S01E01.1080p.mkv'], length: 200_000_000 },
  { path: ['Halloween.Baking.Championship.S01E01.1080p.en.srt'], length: 10_000 },
  { path: ['Halloween.Baking.Championship.S01E02.1080p.mkv'], length: 210_000_000 },
  { path: ['Halloween.Baking.Championship.S01E03.1080p.mkv'], length: 220_000_000 },
  { path: ['Extras', 'sample.mkv'], length: 1_000 },
  { path: ['Extras', 'setup.exe'], length: 100 },
];
const descriptor = bencode({
  announce: 'https://tracker.invalid/announce',
  info: { name: 'Halloween.Baking.Championship.S01.1080p', files: sourceFiles, 'piece length': 16_384, pieces: new Uint8Array(20) },
});
const fingerprint = createHash('sha256').update(descriptor).digest('hex');
const calls: string[] = [];
const requestProblems: string[] = [];
const realFetch = globalThis.fetch;
let server: ReturnType<typeof Bun.serve> | undefined;

try {
  await Promise.all([mkdir(batchRoot), mkdir(mediaRoot)]);
  process.env.BATCH_DIR = batchRoot;
  process.env.MEDIA_ROOT = mediaRoot;
  process.env.TV_DIR = join(mediaRoot, 'TV Shows');
  process.env.MOVIES_DIR = join(mediaRoot, 'Movies');
  process.env.TORPLEX_PROWLARR_API_KEY = apiKey;
  process.env.TORPLEX_PROWLARR_SOURCE_DIR = join(batchRoot, 'prowlarr-sources');
  process.env.TORPLEX_PROWLARR_FALLBACK_PLUGINS = '';
  process.env.TORPLEX_AI_BACKEND = 'codex';
  process.env.TORPLEX_INGEST_WORKER = 'false';
  delete process.env.TORPLEX_NOVA_SCRIPT;

  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const url = new URL(request.url);
      calls.push(url.pathname);
      if (request.headers.get('X-Api-Key') !== apiKey) requestProblems.push('API authentication was missing');
      if (url.searchParams.has('apikey')) requestProblems.push('API authentication leaked into a request URL');
      if (url.pathname === '/api/v1/indexer') return Response.json([{
        id: 1, name: 'Fixture Tracker', protocol: 'torrent', enable: true, supportsSearch: true,
        indexerUrls: ['https://tracker.invalid/'], fields: [],
      }]);
      if (url.pathname === '/api/v1/indexerstatus') return Response.json([]);
      if (url.pathname === '/api/v1/search') {
        if (url.searchParams.get('indexerIds') !== '1') requestProblems.push('Search did not target the indexer');
        return Response.json([{
          title: 'Halloween.Baking.Championship.S01.1080p', indexerId: 1, protocol: 'torrent', guid: 'fixture-season-pack',
          infoHash: 'a'.repeat(40), size: 630_011_100, seeders: 12, leechers: 2,
          infoUrl: 'https://tracker.invalid/details/1',
          downloadUrl: `${url.origin}/1/download?apikey=${apiKey}&link=${downloadToken}&file=season.torrent`,
        }]);
      }
      if (url.pathname === '/1/download') {
        if (url.searchParams.get('link') !== downloadToken) requestProblems.push('Private source mapping was not retained');
        return new Response(new Uint8Array(descriptor), { headers: { 'Content-Type': 'application/x-bittorrent' } });
      }
      requestProblems.push(`Unexpected endpoint ${url.pathname}`);
      return new Response('Unexpected endpoint', { status: 404 });
    },
  });
  const baseUrl = server.url.origin;
  process.env.TORPLEX_PROWLARR_URL = baseUrl;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, baseUrl, 'The fixture must never make a live network request');
    return realFetch(input, init);
  }) as typeof fetch;

  // Import after all paths are isolated: batch captures its filesystem roots at module load.
  const { collectIngestListings } = await import('../../src/lib/server/torrent-search');
  const { inspectIngestSource, enqueueIngestSource } = await import('../../src/lib/server/batch');
  const { planIngestFiles } = await import('../../src/lib/server/ingest-files');
  const work: IngestWork = {
    id: 'fixture-show', title: 'Halloween Baking Championship', year: 2015, type: 'show',
    searchQuery: 'Halloween Baking Championship S01', notes: '', requiredSeasons: [1], catalogComplete: true,
    units: [
      { key: 'S01E01', title: 'First Bake', season: 1, episode: 1, status: 'missing' },
      { key: 'S01E02', title: 'Second Bake', season: 1, episode: 2, status: 'missing' },
      { key: 'S01E03', title: 'Already Present', season: 1, episode: 3, status: 'complete' },
    ],
  };
  const candidates = await collectIngestListings(work, work.searchQuery);
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.match(candidate.sourceUrl, /^prowlarr:\/\/source\/[a-f0-9]{64}$/);
  assert.equal(candidate.seeders, 12);
  for (const secret of [apiKey, downloadToken]) assert.equal(JSON.stringify(candidates).includes(secret), false);

  const metadata = await inspectIngestSource(candidate.sourceUrl);
  assert.equal(metadata.payloadName, 'Halloween.Baking.Championship.S01.1080p');
  assert.equal(metadata.fileCount, 6);
  assert.deepEqual(metadata.files.map(({ index, path, length }) => ({ index, path, length })),
    sourceFiles.map((file, index) => ({ index: index + 1, path: file.path.join('/'), length: file.length })));
  const plan = planIngestFiles(work, metadata);
  assert.deepEqual(new Set(plan.selectedFiles), new Set([1, 2, 3]));
  assert.deepEqual(new Set(plan.unitKeys), new Set(['S01E01', 'S01E02']));
  assert.equal(plan.totalBytes, 410_010_000);
  assert.deepEqual(new Set(plan.routes.map(route => route.relativeDestination)), new Set([
    'Season 01/Halloween Baking Championship - S01E01 - First Bake.mkv',
    'Season 01/Halloween Baking Championship - S01E01 - First Bake.en.srt',
    'Season 01/Halloween Baking Championship - S01E02 - Second Bake.mkv',
  ]));
  const input = {
    id: 'fixture-season-one', requestId: 'fixture-request', workId: work.id,
    catalogKey: 'show:fixture-halloween', title: work.title, mediaType: 'show' as const,
    sourceUrl: candidate.sourceUrl, destinationPath: join(mediaRoot, 'TV Shows', 'Halloween Baking Championship (2015)'),
    approvedAt: new Date().toISOString(), ...plan, expectedTorrentFingerprint: fingerprint,
  };
  await assert.rejects(enqueueIngestSource({ ...input, expectedTorrentFingerprint: '0'.repeat(64) }), /descriptor changed/);
  await assert.rejects(enqueueIngestSource({ ...input, routes: [{ ...plan.routes[0], length: 1 }] }), /route does not match/);
  await assert.rejects(enqueueIngestSource({ ...input, selectedFiles: [6] }), /unsafe catalog file selection/);

  const [first, retry] = await Promise.all([enqueueIngestSource(input), enqueueIngestSource(input)]);
  assert.deepEqual(first, retry, 'Concurrent retry must reuse the same queue entry');
  const manifestText = await readFile(join(batchRoot, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.items.length, 1);
  assert.deepEqual(manifest.items[0], first);
  assert.equal(first.sourceUrl, candidate.sourceUrl);
  assert.equal(first.torrentFile, 'fixture-season-one.torrent');
  assert.equal(first.totalBytes, plan.totalBytes);
  assert.equal(first.fileCount, 3);
  assert.deepEqual(first.selectFiles, plan.selectedFiles);
  assert.deepEqual(first.ingest?.unitKeys, plan.unitKeys);
  assert.deepEqual(first.organize, { strategy: 'routeFiles', files: plan.routes });
  for (const secret of [apiKey, downloadToken]) assert.equal(manifestText.includes(secret), false);
  assert.deepEqual(await readFile(join(batchRoot, 'torrents', first.torrentFile!)), descriptor);
  assert.equal((await stat(join(batchRoot, 'torrents', first.torrentFile!))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(batchRoot, 'torrents')), ['fixture-season-one.torrent']);
  await assert.rejects(enqueueIngestSource({ ...input, unitKeys: ['S01E03'] }), /different source or catalog scope/);

  const beforeRejected = calls.length;
  await assert.rejects(inspectIngestSource(`prowlarr://source/${'b'.repeat(64)}`), /reference is unavailable/);
  await assert.rejects(inspectIngestSource('prowlarr://source/../../passwd'), /URL must use http or https/);
  assert.equal(calls.length, beforeRejected, 'Unknown or malformed references must never reach the network');
  assert.deepEqual(requestProblems, []);
  assert.deepEqual(await readdir(mediaRoot), [], 'Queueing must not start downloading or organizing media');
  assert.equal((await readdir(batchRoot)).includes('torrent-metadata'), false, 'Torrent inspection must not invoke magnet/aria2 resolution');
  assert.equal((await readdir(batchRoot)).includes('staging'), false, 'The web intake only queues work for the existing runner');
  assert.equal((await readdir(join(batchRoot, 'prowlarr-sources'))).length, 1);
  console.log('PASS: Prowlarr search to approved intake');
} finally {
  globalThis.fetch = realFetch;
  await server?.stop(true);
  await rm(root, { recursive: true, force: true });
}
