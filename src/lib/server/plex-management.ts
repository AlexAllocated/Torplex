import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; items?: Schema; enum?: unknown[]; maxLength?: number; maxItems?: number };
const text: Schema = { type: 'string', maxLength: 6000 };
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const plexManagementTools = [{
  type: 'function' as const, name: 'plex_request', strict: true,
  description: 'Manage the configured Plex server, including existing hand-built chronological shows. Read libraries, children/allLeaves, files, metadata, locked fields, artwork, sessions, collections and playlists; edit metadata/index/parentIndex, artwork URLs, matching, collections/playlists, refresh/analyze/scan, watch state and media preferences; delete explicitly requested media. Supply a relative Plex API path and query pairs (empty array when unused); credentials stay private. Typical endpoints: GET /library/sections; GET /library/sections/ID/all; GET /library/metadata/KEY or /children or /allLeaves; PUT /library/sections/ID/all with type,id,index.value,index.locked,title.value,title.locked; DELETE /library/metadata/KEY; GET /status/sessions. Metadata-only ordering edits preserve file identity and watched state. Read affected items first, use stable ratingKeys, preserve unrequested fields, and verify after edits. Explicit deletion removes Plex media files, so first retire Torplex acquisition/queue work to prevent reacquisition. Active playback is protected. Mutations are backed up in a private audit receipt. Server credentials, account/network changes, unrelated filesystem locations, plugins, and host administration are outside this interface.',
  parameters: object({ method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'] }, path: text, query: { type: 'array', items: object({ name: text, value: text }), maxItems: 200 }, reason: text }),
}];
export type PlexRequestArguments = { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; query: Array<{ name: string; value: string }>; reason: string };
export type PlexManagementContext = { signal: AbortSignal; progress(message: string): Promise<void>; request?: { id: string }; toolCallId?: string };
const limit = 8 * 1024 * 1024;
const secretName = /(?:token|password|secret|credential|authorization|apikey|api_key|cookie|claim)/i;
const within = (path: string, root: string) => path === root || path.startsWith(root + sep);
const mediaRoots = () => {
  const base = process.env.MEDIA_ROOT || '/media/plex';
  return [process.env.MOVIES_DIR || join(base, 'Movies'), process.env.TV_DIR || join(base, 'TV Shows'), process.env.WATCHTHROUGHS_DIR || join(base, 'Watchthroughs')].map(p => resolve(p));
};
async function canonical(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(path);
    return parent === path ? path : join(await canonical(parent), path.slice(parent.length + (parent === '/' ? 0 : 1)));
  }
}
async function assertMediaLocation(path: string) {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error('Plex library paths must be absolute media-library paths');
  const clean = resolve(path);
  const roots = mediaRoots();
  if (!roots.some(root => within(clean, root))) throw new Error('Plex library location is outside the configured movie, TV, and watchthrough roots');
  const actual = await canonical(clean);
  const mediaBase = resolve(process.env.MEDIA_ROOT || '/media/plex');
  const actualBase = await canonical(mediaBase);
  const actualRoots = await Promise.all(roots.map(canonical));
  if (!actualRoots.some((root, index) => within(actual, root) && (!within(roots[index], mediaBase) || within(root, actualBase)))) throw new Error('Plex library location escapes through a symlink');
}
function connection() {
  const token = (process.env.PLEX_TOKEN || '').trim();
  if (!token) throw new Error('Plex management requires the server-side Plex token');
  let base: URL;
  try { base = new URL(process.env.PLEX_URL || 'http://127.0.0.1:32400'); }
  catch { throw new Error('Plex server URL is invalid'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Plex server URL must not contain credentials or query parameters');
  return { token, base };
}
function pathOf(value: unknown) {
  if (typeof value !== 'string' || value.length > 6000 || !value.startsWith('/') || value.startsWith('//') || /[\\?#\0\r\n]/.test(value)) throw new Error('Use a relative Plex API path without query parameters');
  let decoded = value;
  for (let i = 0; i < 4; i++) {
    try { const next = decodeURIComponent(decoded); if (next === decoded) break; decoded = next; } catch { throw new Error('Invalid Plex API path encoding'); }
  }
  if (/[\\?#\0\r\n%]/.test(decoded) || decoded.startsWith('//') || decoded.split('/').some(part => part === '.' || part === '..')) throw new Error('Plex API path traversal is not allowed');
  return decoded;
}
function isMutation(args: PlexRequestArguments) {
  return args.method !== 'GET' || /^\/:(?:\/)?(?:scrobble|unscrobble|rate|progress|timeline)$/.test(args.path) || /\/(?:refresh|analyze|emptyTrash|cleanBundles|optimize|terminate)$/.test(args.path);
}
function allowedPath(path: string, method: string) {
  if (/^\/(?:library|playlists|collections|activities)(?:\/|$)/.test(path)) return true;
  if (/^\/:\/(?:prefs|scrobble|unscrobble|rate|progress|timeline)$/.test(path)) return true;
  if (path === '/status/sessions/terminate') return method === 'GET' || method === 'DELETE';
  if (method === 'GET') return path === '/' || /^\/(?:identity|clients|hubs|search|status\/sessions|media\/providers)(?:\/|$)/.test(path);
  return false;
}
function scrub(value: any, token: string): any {
  if (typeof value === 'string') return value.split(token).join('[redacted]').split(encodeURIComponent(token)).join('[redacted]')
    .replace(/<Setting\b[^>]*>/gi, tag => /\bid\s*=\s*["'][^"']*(?:token|password|secret|credential|apikey|cookie)[^"']*["']/i.test(tag) ? tag.replace(/\b(value|default)\s*=\s*(["']).*?\2/gi, '$1="[redacted]"') : tag)
    .replace(/((?:X-Plex-Token|accessToken|authToken|PlexOnlineToken|token|password|secret|apiKey)\s*=\s*["']?)[^\s"'<>;&]+/gi, '$1[redacted]');
  if (Array.isArray(value)) return value.map(item => scrub(item, token));
  if (value && typeof value === 'object') {
    const sensitiveSetting = typeof value.id === 'string' && secretName.test(value.id);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretName.test(key) || (sensitiveSetting && ['value', 'default'].includes(key)) ? '[redacted]' : scrub(item, token)]));
  }
  return value;
}
async function responseBody(response: Response) {
  if (Number(response.headers.get('content-length')) > limit) throw new Error('Plex response is too large; request a smaller page with X-Plex-Container-Start and X-Plex-Container-Size');
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      length += next.value.length;
      if (length > limit) throw new Error('Plex response is too large; request a smaller page');
      chunks.push(next.value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const type = response.headers.get('content-type') || '';
  if (/^(?:image|audio|video)\//i.test(type) || /octet-stream/i.test(type)) return { binary: true, contentType: type, bytes: length, note: 'Use metadata/artwork listing endpoints to inspect or change artwork.' };
  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return text; }
}
async function requestRaw(method: string, path: string, query: Array<{ name: string; value: string }>, signal: AbortSignal) {
  const cfg = connection();
  const url = new URL(path, cfg.base);
  for (const { name, value } of query) url.searchParams.append(name, value);
  let response: Response;
  try { response = await fetch(url, { method, headers: { Accept: 'application/json', 'X-Plex-Token': cfg.token }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }); }
  catch { signal.throwIfAborted(); throw new Error('Plex request failed or timed out; read current state before retrying a mutation'); }
  const data = scrub(await responseBody(response), cfg.token);
  if (!response.ok) throw new Error(`Plex returned HTTP ${response.status}; ${response.status === 401 || response.status === 403 ? 'server access was denied' : 'read the current item before retrying'}`);
  return { status: response.status, data };
}
function metadata(data: any): any[] {
  return Array.isArray(data?.MediaContainer?.Metadata) ? data.MediaContainer.Metadata : [];
}
function files(data: any): string[] {
  return metadata(data).flatMap(item => (Array.isArray(item.Media) ? item.Media : []).flatMap((medium: any) => (Array.isArray(medium.Part) ? medium.Part : []).map((part: any) => part.file).filter((file: any) => typeof file === 'string')));
}
async function sessions(signal: AbortSignal) {
  const result = await requestRaw('GET', '/status/sessions', [], signal);
  if (!result.data || typeof result.data !== 'object' || !result.data.MediaContainer) throw new Error('Plex playback state could not be verified; active media was preserved');
  const container = result.data.MediaContainer;
  if (Number(container.size || 0) > 0 && !Array.isArray(container.Metadata)) throw new Error('Plex playback entries are incomplete; active media was preserved');
  return result.data;
}
export async function assertPlexPathsIdle(paths: string[], signal: AbortSignal): Promise<void> {
  if (!paths.length) return;
  const current = await sessions(signal);
  if (metadata(current).some(item => !files({ MediaContainer: { Metadata: [item] } }).length)) throw new Error('An active Plex session has no verifiable file path; media was preserved');
  const playing = files(current);
  const wanted = await Promise.all(paths.map(path => canonical(resolve(path))));
  const active = await Promise.all(playing.map(path => canonical(resolve(path))));
  if (wanted.some(path => active.some(file => within(file, path) || within(path, file)))) throw new Error('An affected media file is currently playing in Plex; stop playback before moving or removing it');
}
async function metadataSnapshot(path: string, query: Array<{ name: string; value: string }>, signal: AbortSignal) {
  const keys = path.match(/^\/library\/metadata\/([^/]+)(?:\/|$)/)?.[1] || (/^\/library\/sections\/[^/]+\/all$/.test(path) ? query.find(item => item.name === 'id')?.value : undefined);
  if (!keys) return null;
  if (!/^[a-z\d,_.-]+$/i.test(keys)) throw new Error('Plex metadata keys must be stable server identifiers');
  return { path: `/library/metadata/${keys}`, ...(await requestRaw('GET', `/library/metadata/${keys}`, [], signal)) };
}
async function assertDeletionSafe(path: string, before: any, signal: AbortSignal) {
  const current = await sessions(signal);
  const ids = path.match(/^\/library\/metadata\/([^/]+)(?:\/|$)/)?.[1]?.split(',');
  if (ids) {
    if (!before?.data?.MediaContainer || !Array.isArray(before.data.MediaContainer.Metadata) || !before.data.MediaContainer.Metadata.length) throw new Error('Plex media metadata could not be verified before deletion');
    if (metadata(current).some(item => [item.ratingKey, item.parentRatingKey, item.grandparentRatingKey].some(key => ids.includes(String(key))))) throw new Error('An affected Plex item is currently playing; stop playback before deleting it');
    const allFiles = files(before?.data);
    for (const item of metadata(before?.data)) if (['show', 'season'].includes(item.type)) {
      let start = 0;
      for (;;) {
        const result = await requestRaw('GET', `/library/metadata/${encodeURIComponent(item.ratingKey)}/allLeaves`, [{ name: 'X-Plex-Container-Start', value: String(start) }, { name: 'X-Plex-Container-Size', value: '500' }], signal);
        const container = result.data?.MediaContainer;
        if (!container || (Number(container.size || container.totalSize || 0) > 0 && !Array.isArray(container.Metadata))) throw new Error('Plex descendant media could not be verified before deletion');
        const page = metadata(result.data); allFiles.push(...files(result.data)); start += page.length;
        const total = Number(container.totalSize);
        if (!page.length || (Number.isFinite(total) ? start >= total : page.length < 500)) break;
        if (start >= 50_000) throw new Error('Deletion scope is too large; remove smaller explicit groups');
      }
    }
    for (const file of allFiles) await assertMediaLocation(file);
    const playing = await Promise.all(files(current).map(file => canonical(resolve(file))));
    for (const file of allFiles) if (playing.includes(await canonical(resolve(file)))) throw new Error('An affected media file is currently playing; stop playback before deleting it');
  }
  const section = path.match(/^\/library\/sections\/([^/]+)$/)?.[1];
  if (section && metadata(current).some(item => String(item.librarySectionID) === section)) throw new Error('This Plex library has active playback; stop playback before removing it');
}
async function validate(args: PlexRequestArguments) {
  if (!args || !['GET', 'POST', 'PUT', 'DELETE'].includes(args.method)) throw new Error('Unsupported Plex request method');
  args = { ...args, path: pathOf(args.path) };
  if (!allowedPath(args.path, args.method)) throw new Error('This endpoint is outside Plex library and media management');
  if (args.method === 'DELETE' && args.path.startsWith('/library/') && !/^\/library\/(?:metadata\/|collections\/|sections\/[^/]+$)/.test(args.path)) throw new Error('Delete media by its metadata ratingKey so playback and file scope can be verified');
  if (!Array.isArray(args.query) || args.query.length > 200) throw new Error('Plex query must be a bounded list of name/value pairs');
  if (typeof args.reason !== 'string' || args.reason.length > 6000 || (isMutation(args) && !args.reason.trim())) throw new Error('Describe the user-requested purpose of a Plex mutation');
  const safePreferences = /^(?:FriendlyName|ButlerTask\w+|ButlerStartHour|ButlerEndHour|Generate\w+|OnDeck\w+|Library\w+|Music\w+|Photo\w+|Scanner\w+|ScheduledLibrary\w+|autoEmptyTrash|allowMediaDeletion|Transcoder(?:Quality|H264BackgroundPreset|VideoResolutionLimit|ThrottleBuffer|DefaultDuration|ToneMapping|H264Preset|H264Options|HEVCOptions|H264VeryFast|HEVCEncoding|CanOnlyRemuxVideo|CanOnlyRemuxAudio|H264BackgroundPreset|UseVideoToolbox|VideoStreamOnly|AudioStreamOnly|PruneBuffer|DefaultDuration)|HardwareAccelerated\w+|CinemaTrailers\w+)$/;
  for (const pair of args.query) {
    if (!pair || typeof pair.name !== 'string' || typeof pair.value !== 'string' || !pair.name || pair.name.length > 200 || pair.value.length > 6000 || /[\0\r\n]/.test(pair.name + pair.value)) throw new Error('Invalid Plex query name/value');
    if (secretName.test(pair.name) || (/^X-Plex-/i.test(pair.name) && !/^X-Plex-Container-(?:Start|Size)$/i.test(pair.name))) throw new Error('Plex authentication and identity headers are server-managed');
    if (args.path === '/:/prefs' && args.method !== 'GET' && !safePreferences.test(pair.name)) throw new Error('Only media-related Plex preferences can be changed; credentials, network access, and host paths remain protected');
    if (/^(?:location(?:\[\d+\]|\d+)?|path|file|directory)$/i.test(pair.name)) await assertMediaLocation(pair.value);
    if (/^(?:url|thumb|art|theme|poster|banner|squareArt)(?:\.value)?$/i.test(pair.name) && pair.value) {
      let value: URL; try { value = new URL(pair.value, connection().base); } catch { throw new Error('Artwork must use an HTTP(S) URL or a Plex-relative asset path'); }
      if (!['http:', 'https:'].includes(value.protocol) || value.username || value.password) throw new Error('Artwork must use HTTP(S), without credentials or local-file URLs');
    }
    if (pair.name === 'X-Plex-Container-Size' && (!/^\d+$/.test(pair.value) || Number(pair.value) > 1000)) throw new Error('Plex result pages are limited to 1000 items');
  }
  return args;
}

async function atomicAudit(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}
async function previousReceipt(path: string, args: PlexRequestArguments): Promise<any | null> {
  let previous: any;
  try { previous = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Previous Plex operation receipt is unreadable; inspect the item before another mutation');
  }
  if (JSON.stringify(previous.request) !== JSON.stringify(args)) throw new Error('Plex operation ID was already used for different arguments');
  if (previous.status === 'applied') return { ...previous.result, replayed: true };
  throw new Error(`Previous Plex operation ${previous.auditId} has an uncertain outcome. Read affected entries before retrying; use a new call ID only after verifying the requested change is still needed.`);
}
export async function plexRequest(input: PlexRequestArguments, signal: AbortSignal, operationId?: string) {
  signal.throwIfAborted();
  const args = await validate(input);
  const mutation = isMutation(args);
  let auditId: string | null = null;
  let auditPath: string | null = null;
  let audit: any;
  if (mutation) {
    const dir = join(process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch', 'administration', 'plex');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    auditId = operationId ? createHash('sha256').update(operationId).digest('hex') : randomUUID();
    auditPath = join(dir, `${auditId}.json`);
    const previous = await previousReceipt(auditPath, args);
    if (previous) return previous;
    const before = await metadataSnapshot(args.path, args.query, signal);
    if (args.method === 'DELETE') await assertDeletionSafe(args.path, before, signal);
    audit = { version: 1, auditId, startedAt: new Date().toISOString(), request: args, before, status: 'prepared' };
    try { await writeFile(auditPath, JSON.stringify(audit, null, 2), { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return previousReceipt(auditPath, args);
    }
  }
  try {
    const response = await requestRaw(args.method, args.path, args.query, signal);
    const result = { ...response, auditId, note: mutation ? 'Plex accepted the operation. Read the affected entries to verify the final result; media deletions are permanent.' : undefined };
    if (mutation) {
      (await import('./library-inventory')).invalidateLibraryInventoryCache();
      await atomicAudit(auditPath!, { ...audit, status: 'applied', finishedAt: new Date().toISOString(), result });
    }
    return result;
  } catch (error) {
    if (auditPath) await atomicAudit(auditPath, { ...audit, status: 'uncertain', finishedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }).catch(() => {});
    throw error;
  }
}
export async function executePlexManagementTool(name: string, args: any, ctx: PlexManagementContext): Promise<{ handled: boolean; result?: unknown }> {
  if (name !== 'plex_request') return { handled: false };
  if (args.method !== 'GET') await ctx.progress(`Updating Plex: ${args.reason || args.path}`);
  return { handled: true, result: await plexRequest(args, ctx.signal, ctx.toolCallId ? `${ctx.request?.id || 'management'}:${ctx.toolCallId}` : undefined) };
}
