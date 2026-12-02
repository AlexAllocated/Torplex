import { expect, test } from 'bun:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingestQueryCache } from '../src/lib/server/ingest-query-cache';
import { searchSourcesFingerprint } from '../src/lib/server/prowlarr';

test('source diagnostics survive reopening and a changed source generation refreshes the search', async () => {
  const root = await mkdtemp(join(tmpdir(), 'torplex-source-cache-'));
  const previous = { BATCH_DIR: process.env.BATCH_DIR, TORPLEX_SEARCH_GENERATION: process.env.TORPLEX_SEARCH_GENERATION };
  process.env.BATCH_DIR = root;
  process.env.TORPLEX_SEARCH_GENERATION = 'before-new-indexers';
  try {
    let calls = 0;
    const search = async () => { calls++; return {
      candidates: [{ sourceUrl: 'magnet:test' }] as any,
      diagnostics: [{ provider: 'One site', status: 'error' as const, results: 0, message: 'Rate limited' }],
    }; };
    const key = () => `agent:${searchSourcesFingerprint()}:show:query`;
    const first = await (await ingestQueryCache('request-one')).queryWithDiagnostics(key(), search);
    expect(first.cached).toBe(false);
    const restored = await (await ingestQueryCache('request-one')).queryWithDiagnostics(key(), search);
    expect(restored.cached).toBe(true);
    expect(restored.diagnostics).toEqual(first.diagnostics);
    expect(restored.at).toBe(first.at);
    expect(calls).toBe(1);
    const path = join(root, 'search-cache', 'request-one.json');
    const stored = JSON.parse(await readFile(path, 'utf8'));
    stored[key()].at = Date.now() - 61_000;
    await writeFile(path, JSON.stringify(stored));
    expect((await (await ingestQueryCache('request-one')).queryWithDiagnostics(key(), search)).cached).toBe(false);
    expect(calls).toBe(2);
    process.env.TORPLEX_SEARCH_GENERATION = 'after-new-indexers';
    const fresh = await (await ingestQueryCache('request-one')).queryWithDiagnostics(key(), search);
    expect(fresh.cached).toBe(false);
    expect(calls).toBe(3);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
