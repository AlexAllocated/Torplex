import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SearchCandidate } from './torrent-search';
import type { ProwlarrDiagnostic } from './prowlarr';
type SearchResult = { candidates: SearchCandidate[]; diagnostics?: ProwlarrDiagnostic[] };
type Entry = SearchResult & { at: number };
type Entries = Record<string, Entry>;
const writes = new Map<string, Promise<unknown>>();
const searches = new Map<string, Promise<Entry & { cached: boolean }>>();
async function read(path: string): Promise<Entries> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
}
export async function ingestQueryCache(requestId: string) {
  if (!/^[a-z0-9-]+$/i.test(requestId)) throw new Error('Invalid acquisition identifier');
  const root = join(process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch', 'search-cache');
  const path = join(root, `${requestId}.json`);
  const queryWithDiagnostics = async (key: string, search: () => Promise<SearchResult>) => {
    const flightKey = path + '\0' + key;
    const existing = searches.get(flightKey);
    if (existing) return existing;
    const task = (async () => {
      const cached = (await read(path))[key];
      // A failed indexer gets another opportunity soon; healthy searches retain the usual hour cache.
      const ttl = cached?.diagnostics?.some(d => d.status === 'error') ? 60_000 : 3_600_000;
      if (cached && Date.now() - cached.at < ttl) return { ...cached, cached: true };
      const entry: Entry = { ...await search(), at: Date.now() };
      const write = (writes.get(path) || Promise.resolve()).catch(() => {}).then(async () => {
        let entries = await read(path);
        entries[key] = entry;
        entries = Object.fromEntries(Object.entries(entries).sort((a, b) => b[1].at - a[1].at).slice(0, 256));
        await mkdir(root, { recursive: true });
        const temp = `${path}.${randomUUID()}.tmp`;
        await writeFile(temp, JSON.stringify(entries), { mode: 0o600 });
        await rename(temp, path);
      });
      writes.set(path, write);
      try { await write; } finally { if (writes.get(path) === write) writes.delete(path); }
      return { ...entry, cached: false };
    })();
    searches.set(flightKey, task);
    try { return await task; } finally { if (searches.get(flightKey) === task) searches.delete(flightKey); }
  };
  return {
    queryWithDiagnostics,
    async query(key: string, search: () => Promise<SearchCandidate[]>) {
      return (await queryWithDiagnostics(key, async () => ({ candidates: await search() }))).candidates;
    },
  };
}
