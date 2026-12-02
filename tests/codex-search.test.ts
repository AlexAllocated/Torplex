import { test, expect } from 'bun:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectIngestListings, createTorrentSearchProposal, torrentSearchConfig } from '../src/lib/server/torrent-search';

test('Codex searches providers without an API key and cannot invoke the legacy paid search', async () => {
  const root = await mkdtemp(join(tmpdir(), 'torplex-codex-search-'));
  const keys = ['OPENAI_API_KEY', 'TORPLEX_AI_BACKEND', 'TORPLEX_NOVA_SCRIPT', 'TORPLEX_SEARCH_PLUGINS', 'TORPLEX_PYTHON'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    const script = join(root, 'provider.py');
    await writeFile(script, 'print("magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|Example S01E01|1000|7|0|https://example.com")\n');
    delete process.env.OPENAI_API_KEY;
    process.env.TORPLEX_AI_BACKEND = 'codex';
    process.env.TORPLEX_NOVA_SCRIPT = script;
    process.env.TORPLEX_SEARCH_PLUGINS = 'fixture';
    process.env.TORPLEX_PYTHON = 'python3';
    expect(torrentSearchConfig().available).toBe(true);
    const found = await collectIngestListings({ id: 'example', title: 'Example', type: 'show' } as any, 'Example S01E01');
    expect(found).toHaveLength(1);
    expect(found[0].seeders).toBe(7);
    expect(found[0].name).toBe('Example S01E01');
    // Even an accidentally retained legacy key cannot turn Codex research into API billing.
    process.env.OPENAI_API_KEY = 'unused-test-key';
    await expect(createTorrentSearchProposal('Example full series')).rejects.toThrow('COMPUTER conversation');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
