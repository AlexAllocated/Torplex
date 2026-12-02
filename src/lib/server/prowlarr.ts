import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SearchCandidate, SearchWork } from './torrent-search';

type Protocol = 'torrent';
export type ProwlarrDiagnostic = {
  provider: string;
  indexerId?: number;
  protocol?: Protocol;
  status: 'healthy' | 'error' | 'disabled' | 'unconfigured';
  results: number;
  message: string;
};
export type ProwlarrSearchResult = {
  configured: boolean;
  candidates: SearchCandidate[];
  diagnostics: ProwlarrDiagnostic[];
};
export type ProwlarrSource =
  | { protocol: Protocol; bytes: Uint8Array; filename: string }
  | { protocol: 'torrent'; magnetUri: string };

type Config = { base: URL; apiKey: string; timeoutMs: number; concurrency: number };
type RegisteredSource = {
  version: 1;
  url: string;
  protocol: Protocol;
  indexerId: number;
  filename: string;
  redirectOrigins: string[];
};
const maxResponseBytes = 8 * 1024 * 1024;
const maxMetadataBytes = 32 * 1024 * 1024;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const registryPath = () => process.env.TORPLEX_PROWLARR_SOURCE_DIR
  || join(process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch', 'prowlarr-sources');
const integer = (value: unknown, fallback = 0) => Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : fallback;
const bounded = (value: string | undefined, fallback: number, min: number, max: number) => Math.min(max, Math.max(min, Number(value) || fallback));

export function prowlarrSearchConfig() {
  return {
    configured: Boolean(process.env.TORPLEX_PROWLARR_URL?.trim() && process.env.TORPLEX_PROWLARR_API_KEY?.trim()),
  };
}

/** Include this in durable query keys when source configuration changes. Never includes credentials. */
export function searchSourcesFingerprint() {
  return hash(JSON.stringify({
    prowlarr: process.env.TORPLEX_PROWLARR_URL || '',
    configured: prowlarrSearchConfig().configured,
    fallback: process.env.TORPLEX_PROWLARR_FALLBACK_PLUGINS || '',
    nova: process.env.TORPLEX_SEARCH_PLUGINS || '',
    generation: process.env.TORPLEX_SEARCH_GENERATION || '',
  })).slice(0, 16);
}

function config(): Config | null {
  if (!prowlarrSearchConfig().configured) return null;
  let base: URL;
  try {
    base = new URL(process.env.TORPLEX_PROWLARR_URL!.trim().replace(/\/+$/, '') + '/');
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
  } catch { throw new Error('Prowlarr URL must be an HTTP(S) service address without credentials or query parameters'); }
  return {
    base, apiKey: process.env.TORPLEX_PROWLARR_API_KEY!.trim(),
    timeoutMs: bounded(process.env.TORPLEX_PROWLARR_TIMEOUT_MS, 25000, 1000, 60000),
    concurrency: bounded(process.env.TORPLEX_PROWLARR_CONCURRENCY, 3, 1, 4),
  };
}

function protocolOf(value: unknown): Protocol | undefined {
  return value === 'torrent' || value === 2 ? 'torrent' : undefined;
}
function safeText(value: unknown, secrets: string[], limit = 300) {
  let text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
  for (const secret of secrets.filter(value => value.length >= 3)) {
    text = text.split(secret).join('[redacted]').split(encodeURIComponent(secret)).join('[redacted]');
  }
  return text.slice(0, limit);
}
function publicUrl(value: unknown, secrets: string[]) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    url.search = ''; url.hash = '';
    return safeText(url.href, secrets, 2000).includes('[redacted]') ? '' : url.href;
  } catch { return ''; }
}
function cleanMagnet(value: unknown) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'magnet:') return null;
    const xt = url.searchParams.getAll('xt').find(value => /^urn:btih:(?:[a-f\d]{40}|[a-z2-7]{32})$/i.test(value));
    if (!xt) return null;
    // Preserve public announce endpoints so metadata does not depend on a cold DHT lookup.
    // Private tracker credentials commonly occur in userinfo, query strings or nonstandard paths.
    const trackers = new Set<string>();
    for (const value of url.searchParams.getAll('tr')) {
      try {
        const tracker = new URL(value);
        if (!['udp:', 'http:', 'https:'].includes(tracker.protocol) || tracker.username || tracker.password
          || tracker.search || tracker.hash || !/^\/(?:announce|tracker)(?:\.php)?\/?$/i.test(tracker.pathname)
          || !/^[a-z\d.-]+\.[a-z]{2,}$/i.test(tracker.hostname) || /\.(?:local|localhost|internal)$/i.test(tracker.hostname)) continue;
        trackers.add(tracker.href);
        if (trackers.size >= 16) break;
      } catch {}
    }
    return `magnet:?xt=${xt}${[...trackers].map(tracker => `&tr=${encodeURIComponent(tracker)}`).join('')}`;
  } catch { return null; }
}
function infoHash(value: unknown) {
  const text = String(value || '').toLowerCase();
  return /^(?:[a-f\d]{40}|[a-z2-7]{32})$/.test(text) ? text : undefined;
}
function filename(title: string, _protocol: Protocol) {
  return `${title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 180) || 'source'}.torrent`;
}
function requestSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}
async function bodyBytes(response: Response, max: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > max) throw new Error('Source response exceeded the size limit');
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > max) throw new Error('Source response exceeded the size limit');
      chunks.push(next.value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
function statusMessage(status: number) {
  if (status === 401 || status === 403) return 'authentication or access denied';
  if (status === 429) return 'rate limited; retry later';
  if (status >= 500) return 'service or upstream indexer failed';
  return 'request failed';
}
async function jsonRequest(cfg: Config, path: string, signal?: AbortSignal): Promise<any> {
  try {
    const response = await fetch(new URL(path, cfg.base), {
      headers: { 'X-Api-Key': cfg.apiKey, Accept: 'application/json' },
      signal: requestSignal(signal, cfg.timeoutMs), redirect: 'error',
    });
    if (!response.ok) throw new Error(`Prowlarr HTTP ${response.status}: ${statusMessage(response.status)}`);
    try { return JSON.parse(new TextDecoder().decode(await bodyBytes(response, maxResponseBytes))); }
    catch { throw new Error('Prowlarr returned an invalid or oversized response'); }
  } catch (error) {
    if (signal?.aborted) throw signal.reason || new DOMException('Search cancelled', 'AbortError');
    if (error instanceof Error && /^Prowlarr (HTTP|returned)/.test(error.message)) throw error;
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) throw new Error('Prowlarr search timed out; no conclusion about source availability');
    throw new Error('Prowlarr could not be reached; no conclusion about source availability');
  }
}
function validatedProxyUrl(value: unknown, cfg: Config, indexerId: number) {
  const url = new URL(String(value), cfg.base);
  if (url.origin !== cfg.base.origin || url.pathname !== `${cfg.base.pathname}${indexerId}/download`
    || url.username || url.password || url.hash || !url.searchParams.get('link') || !url.searchParams.get('file')) {
    throw new Error('Prowlarr returned an unsupported source address');
  }
  // API authentication is always supplied privately in a header, never in a returned source URL.
  for (const key of [...url.searchParams.keys()]) if (!['link', 'file'].includes(key)) url.searchParams.delete(key);
  return url;
}
async function registerSource(row: any, indexer: any, cfg: Config, protocol: Protocol, title: string) {
  const direct = protocol === 'torrent' ? cleanMagnet(row.magnetUrl || row.downloadUrl) : null;
  if (direct) return direct;
  // Native hash catalogs such as TorrentsCSV expose only the content hash, without either URL.
  const hashOnly = infoHash(row.infoHash);
  if (!row.downloadUrl && !row.magnetUrl && hashOnly) return `magnet:?xt=urn:btih:${hashOnly}`;
  const url = validatedProxyUrl(row.downloadUrl || row.magnetUrl, cfg, indexer.id);
  const redirectOrigins = new Set<string>();
  const configuredUrls = [
    ...(Array.isArray(indexer.indexerUrls) ? indexer.indexerUrls : []),
    ...(Array.isArray(indexer.fields) ? indexer.fields.filter((field: any) => /^(baseUrl|apiUrl|url)$/i.test(field.name)).map((field: any) => field.value) : []),
  ];
  for (const value of configuredUrls) {
    try { const target = new URL(value); if (['http:', 'https:'].includes(target.protocol) && !target.username && !target.password) redirectOrigins.add(target.origin); } catch {}
  }
  const record: RegisteredSource = { version: 1, url: url.href, protocol, indexerId: indexer.id, filename: filename(title, protocol), redirectOrigins: [...redirectOrigins] };
  const id = hash(`${cfg.base.href}:${protocol}:${indexer.id}:${infoHash(row.infoHash) || row.guid || url.href}`);
  const dir = registryPath();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `${id}.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
  await rename(temporary, join(dir, `${id}.json`));
  return `prowlarr://source/${id}`;
}

export function isProwlarrSource(sourceUrl: string) { return /^prowlarr:\/\/source\/[a-f0-9]{64}$/.test(sourceUrl); }

/** Resolve only a server-registered Prowlarr download endpoint, never an AI-supplied HTTP URL. */
export async function resolveProwlarrSource(sourceUrl: string, signal?: AbortSignal): Promise<ProwlarrSource> {
  if (!isProwlarrSource(sourceUrl)) throw new Error('Invalid Prowlarr source reference');
  const cfg = config();
  if (!cfg) throw new Error('Prowlarr is not configured');
  let record: RegisteredSource;
  try { record = JSON.parse(await readFile(join(registryPath(), `${sourceUrl.slice('prowlarr://source/'.length)}.json`), 'utf8')); }
  catch { throw new Error('Prowlarr source reference is unavailable; search again'); }
  if (record.version !== 1 || !Number.isSafeInteger(record.indexerId) || record.indexerId < 1 || !protocolOf(record.protocol)) throw new Error('Invalid Prowlarr source record');
  let url = validatedProxyUrl(record.url, cfg, record.indexerId);
  const boundedSignal = requestSignal(signal, cfg.timeoutMs);
  for (let redirects = 0; redirects < 5; redirects++) {
    let response: Response;
    try {
      response = await fetch(url, { redirect: 'manual', signal: boundedSignal,
        headers: url.origin === cfg.base.origin ? { 'X-Api-Key': cfg.apiKey } : {},
      });
    } catch {
      if (signal?.aborted) throw signal.reason || new DOMException('Source inspection cancelled', 'AbortError');
      throw new Error('Prowlarr source download failed or timed out');
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      const magnet = record.protocol === 'torrent' ? cleanMagnet(location) : null;
      if (magnet) return { protocol: 'torrent', magnetUri: magnet };
      let next: URL;
      try { next = new URL(location || '', url); } catch { throw new Error('Prowlarr returned an invalid source redirect'); }
      if (!location || !['http:', 'https:'].includes(next.protocol) || next.username || next.password
        || !Array.isArray(record.redirectOrigins) || !record.redirectOrigins.includes(next.origin)
        || (url.protocol === 'https:' && next.protocol !== 'https:')) throw new Error('Prowlarr source redirected outside its configured indexer');
      url = next;
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Prowlarr source HTTP ${response.status}: ${statusMessage(response.status)}`); }
    let bytes: Uint8Array;
    try { bytes = await bodyBytes(response, maxMetadataBytes); } catch { throw new Error('Source metadata is unreadable or exceeds the size limit'); }
    if (!bytes.length) throw new Error('Prowlarr returned empty source metadata');
    return { protocol: record.protocol, bytes, filename: filename(record.filename.replace(/\.torrent$/i, ''), record.protocol) };
  }
  throw new Error('Prowlarr source exceeded the redirect limit');
}

/** Each indexer has its own timeout/result so one failing site cannot erase healthy results. */
export async function searchProwlarr(work: SearchWork, query: string, signal?: AbortSignal): Promise<ProwlarrSearchResult> {
  let cfg: Config | null;
  try { cfg = config(); } catch (error) {
    return { configured: true, candidates: [], diagnostics: [{ provider: 'Prowlarr', status: 'error', results: 0, message: (error as Error).message }] };
  }
  if (!cfg) return { configured: false, candidates: [], diagnostics: [] };
  const diagnostics: ProwlarrDiagnostic[] = [];
  let indexers: any[];
  try {
    const result = await jsonRequest(cfg, 'api/v1/indexer', signal);
    if (!Array.isArray(result)) throw new Error('Prowlarr returned an invalid indexer list');
    indexers = result.filter(row => row && Number.isSafeInteger(row.id) && row.id > 0).slice(0, 40);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { configured: true, candidates: [], diagnostics: [{ provider: 'Prowlarr', status: 'error', results: 0, message: (error as Error).message }] };
  }
  const secrets = [cfg.apiKey, ...indexers.flatMap(indexer => (Array.isArray(indexer.fields) ? indexer.fields : [])
    .filter((field: any) => /key|password|token|secret|cookie|username/i.test(field.name))
    .map((field: any) => typeof field.value === 'string' ? field.value : ''))];
  const candidates: SearchCandidate[] = [];
  const pending: any[] = [];
  const started = Date.now();
  for (const indexer of indexers) {
    const protocol = protocolOf(indexer.protocol);
    const provider = safeText(indexer.name || `Indexer ${indexer.id}`, secrets, 100);
    const diagnostic: ProwlarrDiagnostic = { provider, indexerId: indexer.id, protocol, status: 'healthy', results: 0, message: '' };
    diagnostics.push(diagnostic);
    if (!indexer.enable || indexer.supportsSearch === false || !protocol) {
      Object.assign(diagnostic, { status: 'disabled', message: 'Indexer is disabled or is not a searchable torrent indexer' });
    } else if (Date.parse(indexer.status?.disabledTill || '') > started) {
      Object.assign(diagnostic, { status: 'error', message: 'Indexer is temporarily unavailable after recent failures; retry later' });
    } else pending.push({ indexer, diagnostic, protocol });
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency, pending.length) }, async () => {
    while (next < pending.length) {
      const { indexer, diagnostic, protocol } = pending[next++];
      try {
        const params = new URLSearchParams({ query: query.trim().slice(0, 500), type: 'search', indexerIds: String(indexer.id), limit: '200' });
        const rows = await jsonRequest(cfg!, `api/v1/search?${params}`, signal);
        if (!Array.isArray(rows)) throw new Error('Prowlarr returned an invalid search response');
        let rejected = 0;
        for (const row of rows.slice(0, 400)) {
          if (!row || row.indexerId !== indexer.id || protocolOf(row.protocol) !== protocol || !row.title) { rejected++; continue; }
          try {
            const name = safeText(row.title, secrets);
            const sourceUrl = await registerSource(row, indexer, cfg!, protocol, name);
            const hashValue = infoHash(row.infoHash) || infoHash(cleanMagnet(sourceUrl)?.match(/urn:btih:([a-z\d]+)/i)?.[1]);
            candidates.push({
              id: `candidate-${hash(`${work.id}:${hashValue || sourceUrl}`).slice(0, 24)}`, workId: work.id,
              name, sourceUrl, protocol, indexerId: indexer.id, ...(hashValue ? { infoHash: hashValue } : {}),
              descriptionUrl: publicUrl(row.infoUrl || row.commentUrl, secrets),
              providerUrl: publicUrl(indexer.indexerUrls?.[0] || '', secrets), provider: diagnostic.provider,
              sizeBytes: integer(row.size, -1), seeders: integer(row.seeders), leechers: integer(row.leechers),
              publishedAt: Number.isFinite(Date.parse(row.publishDate)) ? Math.floor(Date.parse(row.publishDate) / 1000) : -1,
            });
            diagnostic.results++;
          } catch { rejected++; }
        }
        diagnostic.message = rejected
          ? `Search completed; ${rejected} unsupported or invalid source listings were excluded`
          : diagnostic.results ? 'Search completed' : 'Search completed with no matches for this query';
        if (rows.length && !diagnostic.results && rejected) diagnostic.status = 'error';
      } catch (error) {
        if (signal?.aborted) throw error;
        diagnostic.status = 'error'; diagnostic.message = (error as Error).message;
      }
    }
  }));
  // Prowlarr can return an empty HTTP 200 after an upstream error. Check its recorded health too.
  if (pending.length) {
    try {
      const statuses = await jsonRequest(cfg, 'api/v1/indexerstatus', signal);
      for (const status of Array.isArray(statuses) ? statuses : []) {
        const diagnostic = diagnostics.find(entry => entry.indexerId === status.indexerId && entry.status === 'healthy');
        if (diagnostic && !diagnostic.results && (Date.parse(status.disabledTill || '') > Date.now() || Date.parse(status.mostRecentFailure || '') >= started - 1000)) {
          diagnostic.status = 'error'; diagnostic.message = 'Indexer reported an upstream failure; empty results do not establish that no sources exist';
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      diagnostics.push({ provider: 'Prowlarr health', status: 'error', results: 0, message: 'Indexer health could not be checked; empty results may reflect an upstream failure' });
    }
  }
  if (!indexers.length) diagnostics.push({ provider: 'Prowlarr', status: 'unconfigured', results: 0, message: 'No indexers have been added to Prowlarr' });
  const unique = new Map<string, SearchCandidate>();
  for (const candidate of candidates) {
    const key = candidate.infoHash || candidate.sourceUrl;
    const previous = unique.get(key);
    if (!previous || candidate.seeders > previous.seeders) unique.set(key, candidate);
  }
  return { configured: true, candidates: [...unique.values()], diagnostics };
}
