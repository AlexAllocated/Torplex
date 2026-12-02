import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProwlarrSource, resolveProwlarrSource, searchProwlarr, searchSourcesFingerprint } from '../src/lib/server/prowlarr';
import { collectIngestListings, collectIngestSearchDiagnostics, torrentSearchConfig, type SearchWork } from '../src/lib/server/torrent-search';

const keys = ['TORPLEX_PROWLARR_URL', 'TORPLEX_PROWLARR_API_KEY', 'TORPLEX_PROWLARR_SOURCE_DIR', 'TORPLEX_PROWLARR_TIMEOUT_MS',
  'TORPLEX_PROWLARR_FALLBACK_PLUGINS', 'TORPLEX_SEARCH_PLUGINS', 'TORPLEX_NOVA_SCRIPT', 'TORPLEX_PYTHON', 'TORPLEX_AI_BACKEND', 'TORPLEX_SEARCH_GENERATION'];
const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const work: SearchWork = { id: 'halloween', title: 'Halloween Baking Championship', year: 2015, type: 'show', searchQuery: '', notes: '', requiredSeasons: [] };
const base = 'http://prowlarr.test:9696';
const secret = 'test-api-key-must-not-escape';
let directory: string;
let calls: Array<{ url: URL; init: RequestInit }>;

function mock(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
}
const json = (value: unknown, status = 200) => Response.json(value, { status });
function indexer(id = 1, overrides: Record<string, unknown> = {}) {
  return { id, name: id === 1 ? '1337x' : `Indexer ${id}`, protocol: 'torrent', enable: true, supportsSearch: true,
    indexerUrls: ['https://indexer.test/'], fields: [{ name: 'apiKey', value: 'indexer-secret-passkey' }], ...overrides };
}
function release(indexerId = 1, overrides: Record<string, unknown> = {}) {
  return { title: 'Halloween.Baking.Championship.S01E01.1080p', indexerId, protocol: 'torrent',
    guid: `release-${indexerId}`, infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', size: 123456789, seeders: 7, leechers: 2,
    publishDate: '2026-10-20T03:00:00Z', infoUrl: `https://indexer.test/view/123?apikey=indexer-secret-passkey`,
    downloadUrl: `${base}/${indexerId}/download?apikey=${secret}&link=encoded-private-token&file=Episode`, ...overrides };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'torplex-prowlarr-'));
  process.env.TORPLEX_PROWLARR_URL = base;
  process.env.TORPLEX_PROWLARR_API_KEY = secret;
  process.env.TORPLEX_PROWLARR_SOURCE_DIR = directory;
  process.env.TORPLEX_AI_BACKEND = 'codex';
  delete process.env.TORPLEX_PROWLARR_FALLBACK_PLUGINS;
  calls = [];
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(directory, { recursive: true, force: true });
});

test('searches indexers separately, deduplicates hashes, keeps partial failures, and never exposes source credentials', async () => {
  mock(url => {
    if (url.pathname === '/api/v1/indexer') return json([indexer(), indexer(2), indexer(3), indexer(4, { protocol: 'usenet' })]);
    if (url.pathname === '/api/v1/indexerstatus') return json([]);
    const id = Number(url.searchParams.get('indexerIds'));
    if (id === 3) return new Response(`private error: ${secret}`, { status: 503 });
    return json([release(id, { seeders: id === 2 ? 15 : 7, title: `Episode ${secret} indexer-secret-passkey` })]);
  });
  const result = await searchProwlarr(work, 'Halloween Baking Championship');
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0].seeders).toBe(15);
  expect(result.candidates[0].indexerId).toBe(2);
  expect(result.candidates[0].protocol).toBe('torrent');
  expect(result.candidates[0].descriptionUrl).toBe('https://indexer.test/view/123');
  expect(isProwlarrSource(result.candidates[0].sourceUrl)).toBe(true);
  expect(result.diagnostics.find(entry => entry.indexerId === 3)?.status).toBe('error');
  expect(result.diagnostics.find(entry => entry.indexerId === 4)?.status).toBe('disabled');
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain('indexer-secret-passkey');
  expect(JSON.stringify(result)).not.toContain('encoded-private-token');
  expect(calls.filter(call => call.url.pathname === '/api/v1/search').map(call => call.url.searchParams.get('indexerIds')).sort()).toEqual(['1', '2', '3']);
  expect(calls.every(call => call.url.searchParams.get('apikey') === null && new Headers(call.init.headers).get('X-Api-Key') === secret)).toBe(true);
  for (const file of await readdir(directory)) {
    expect((await stat(join(directory, file))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(directory, file), 'utf8')).not.toContain(secret);
  }
});

test('bounded failures distinguish failed source searches from a genuinely empty catalog query', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()])
    : url.pathname === '/api/v1/indexerstatus' ? json([{ indexerId: 1, mostRecentFailure: new Date().toISOString() }]) : json([]));
  const result = await searchProwlarr(work, 'missing');
  expect(result.candidates).toHaveLength(0);
  expect(result.diagnostics[0].status).toBe('error');
  await expect(collectIngestListings(work, 'missing')).rejects.toThrow('All configured source searches failed');
  expect(collectIngestSearchDiagnostics(work.id, 'missing')[0].message).toContain('upstream failure');

  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : json([]));
  expect(await collectIngestListings(work, 'none')).toEqual([]);
  expect(collectIngestSearchDiagnostics(work.id, 'none')[0].status).toBe('healthy');
});

test('authentication errors do not expose upstream error bodies or request headers', async () => {
  mock(() => new Response(`apikey=${secret}`, { status: 401 }));
  const result = await searchProwlarr(work, 'Halloween');
  expect(result.diagnostics[0].message).toContain('authentication');
  expect(JSON.stringify(result)).not.toContain(secret);
});

test('redacts credentials before truncating untrusted listing titles', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()])
    : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([release(1, { title: `${'x'.repeat(290)}${secret}` })]));
  const result = await searchProwlarr(work, 'Halloween');
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0].name).not.toContain(secret.slice(0, 10));
  expect(result.candidates[0].name).toEndWith('[redacted]');
});

test('rejects external downloads, wrong proxy paths, mismatched indexers, and records with unsafe origins', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([
    release(1, { downloadUrl: 'http://127.0.0.1/private' }),
    release(1, { downloadUrl: `${base}/api/v1/config/host?link=x&file=x` }),
    release(2),
  ]));
  const result = await searchProwlarr(work, 'Halloween');
  expect(result.candidates).toEqual([]);
  expect(result.diagnostics[0].status).toBe('error');
  await expect(resolveProwlarrSource(`${base}/1/download?link=x&file=x`)).rejects.toThrow('Invalid Prowlarr source');
  await expect(resolveProwlarrSource('prowlarr://source/../../passwd')).rejects.toThrow('Invalid Prowlarr source');

  const id = 'a'.repeat(64);
  await writeFile(join(directory, `${id}.json`), JSON.stringify({ version: 1, protocol: 'torrent', indexerId: 1, url: 'http://127.0.0.1/1/download?link=x&file=x' }));
  await expect(resolveProwlarrSource(`prowlarr://source/${id}`)).rejects.toThrow('unsupported source address');
});

test('resolves durable source references to bounded torrent bytes and handles a magnet redirect', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([release()]));
  const candidate = (await searchProwlarr(work, 'Halloween')).candidates[0];
  mock((url, init) => {
    expect(url.pathname).toBe('/1/download');
    expect(url.searchParams.has('apikey')).toBe(false);
    expect(new Headers(init.headers).get('X-Api-Key')).toBe(secret);
    return new Response('d4:infod4:name7:Episodeee', { headers: { 'Content-Type': 'application/x-bittorrent' } });
  });
  const result = await resolveProwlarrSource(candidate.sourceUrl);
  expect('bytes' in result && new TextDecoder().decode(result.bytes)).toContain('Episode');
  expect('filename' in result && result.filename).toEndWith('.torrent');
  mock(() => new Response(null, { status: 302, headers: { Location: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&tr=https://tracker.test/indexer-secret-passkey' } }));
  const magnet = await resolveProwlarrSource(candidate.sourceUrl);
  expect(magnet).toEqual({ protocol: 'torrent', magnetUri: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
});

test('public magnet announce trackers remain available while credentialed endpoints are excluded', async () => {
  const publicTrackers = ['udp://tracker.opentrackr.org:1337/announce', 'https://tracker.example.org/announce.php'];
  const privateTrackers = [
    'https://tracker.example.org/announce?passkey=secret',
    'https://user:password@tracker.example.org/announce',
    'https://tracker.example.org/passkey/announce',
    'https://tracker.example.org/announce#secret',
    'http://127.0.0.1/announce',
    'file:///announce',
  ];
  const magnetUrl = 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=private-display-name'
    + [...publicTrackers, ...privateTrackers].map(tracker => `&tr=${encodeURIComponent(tracker)}`).join('');
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([release(1, { infoHash: null, magnetUrl })]));
  const candidate = (await searchProwlarr(work, 'Halloween')).candidates[0];
  expect(new URL(candidate.sourceUrl).searchParams.getAll('tr')).toEqual(publicTrackers);
  expect(candidate.infoHash).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  expect(candidate.sourceUrl).not.toContain('secret');
  expect(candidate.sourceUrl).not.toContain('private-display-name');
});

test('native hash-only catalogs such as TorrentsCSV produce validated magnet sources', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer(5, { name: 'TorrentsCSV' })])
    : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([
      release(5, { downloadUrl: null, magnetUrl: null, infoHash: '6178ae1765d3e1a9cd96649984ed0db02b171b88' }),
      release(5, { downloadUrl: null, magnetUrl: null, infoHash: 'invalid&tr=http://private/announce' }),
    ]));
  const result = await searchProwlarr(work, 'Halloween');
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0].sourceUrl).toBe('magnet:?xt=urn:btih:6178ae1765d3e1a9cd96649984ed0db02b171b88');
  expect(result.candidates[0].infoHash).toBe('6178ae1765d3e1a9cd96649984ed0db02b171b88');
  expect(result.diagnostics[0].status).toBe('healthy');
  expect(result.diagnostics[0].results).toBe(1);
  expect(result.diagnostics[0].message).toContain('1 unsupported');
});

test('redirects may only use the indexer configured origins and never receive the Prowlarr API key', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([release()]));
  const candidate = (await searchProwlarr(work, 'Halloween')).candidates[0];
  mock(url => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:22/private' } }));
  await expect(resolveProwlarrSource(candidate.sourceUrl)).rejects.toThrow('outside its configured indexer');
  mock((url, init) => {
    if (url.origin === base) return new Response(null, { status: 302, headers: { Location: 'https://indexer.test/download?token=private-token' } });
    expect(new Headers(init.headers).has('X-Api-Key')).toBe(false);
    return new Response('torrent bytes');
  });
  expect('bytes' in await resolveProwlarrSource(candidate.sourceUrl)).toBe(true);
});

test('cancelled searches stop immediately and do not become an empty-result cache entry', async () => {
  const controller = new AbortController();
  mock((_url, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    controller.abort();
  }));
  await expect(searchProwlarr(work, 'Halloween', controller.signal)).rejects.toThrow();
});

test('a slow indexer times out independently without dropping fast results', async () => {
  process.env.TORPLEX_PROWLARR_TIMEOUT_MS = '1000';
  mock((url, init) => {
    if (url.pathname === '/api/v1/indexer') return json([indexer(), indexer(2)]);
    if (url.pathname === '/api/v1/indexerstatus') return json([]);
    if (url.searchParams.get('indexerIds') === '1') return json([release()]);
    return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
  });
  const result = await searchProwlarr(work, 'Halloween');
  expect(result.candidates).toHaveLength(1);
  expect(result.diagnostics.find(entry => entry.indexerId === 1)?.status).toBe('healthy');
  expect(result.diagnostics.find(entry => entry.indexerId === 2)?.message).toContain('timed out');
});

test('oversized metadata and malformed search payloads cannot become valid sources', async () => {
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()])
    : url.pathname === '/api/v1/indexerstatus' ? json([]) : new Response(`<html>${secret}</html>`));
  const failed = await searchProwlarr(work, 'Halloween');
  expect(failed.diagnostics[0].status).toBe('error');
  expect(JSON.stringify(failed)).not.toContain(secret);
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : url.pathname === '/api/v1/indexerstatus' ? json([]) : json([release()]));
  const candidate = (await searchProwlarr(work, 'Halloween')).candidates[0];
  mock(() => new Response('large payload', { headers: { 'Content-Length': String(33 * 1024 * 1024) } }));
  await expect(resolveProwlarrSource(candidate.sourceUrl)).rejects.toThrow('size limit');
});

test('Prowlarr is available without Nova and only explicitly selected legacy fallbacks run', async () => {
  const script = join(directory, 'provider.py');
  await writeFile(script, 'import sys\nprint("magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb|"+sys.argv[1]+"|1000|4|0|https://fallback.test")\n');
  process.env.TORPLEX_NOVA_SCRIPT = script;
  process.env.TORPLEX_PYTHON = 'python3';
  process.env.TORPLEX_SEARCH_PLUGINS = 'old_a,old_b';
  mock(url => url.pathname === '/api/v1/indexer' ? json([indexer()]) : json([]));
  expect(torrentSearchConfig().available).toBe(true);
  expect(await collectIngestListings(work, 'no fallback')).toEqual([]);
  process.env.TORPLEX_PROWLARR_FALLBACK_PLUGINS = 'torrents_csv';
  const result = await collectIngestListings(work, 'fallback');
  expect(result).toHaveLength(1);
  expect(result[0].name).toBe('torrents_csv');
  expect(torrentSearchConfig().providers).toEqual(['Prowlarr', 'torrents_csv']);
  const fingerprint = searchSourcesFingerprint();
  process.env.TORPLEX_SEARCH_GENERATION = '2';
  expect(searchSourcesFingerprint()).not.toBe(fingerprint);
  delete process.env.TORPLEX_PROWLARR_URL;
  expect((await collectIngestListings(work, 'legacy'))[0].name).toBe('old_a,old_b');
});
