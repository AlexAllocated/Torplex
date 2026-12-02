import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "fs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from 'node:crypto';
import { adoptProbePayload } from './acquisition-source-probe';
import { transferIsHeld } from './acquisition-transfer-control';
import { aria2NetworkPolicyArgs } from "#lib/server/aria2-policy";
import { link, mkdir, readdir, rename, rm, writeFile } from "fs/promises";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { basename, join } from "path";
import { createSmartIntakePlan, smartIntakeConfig } from "#lib/server/smart-intake";
import { ProgressSnapshotStore } from "#lib/server/progress-snapshots";
import { seasonNumbersFromManifest } from "#lib/server/torrent-coverage";
import { withManifestLock } from "./manifest-lock";
import { safeIngestPath, type IngestFileRoute } from "./ingest-files";
import { isProwlarrSource, resolveProwlarrSource } from './prowlarr';

export const root = process.env.BATCH_DIR ?? "/media/plex/.downloads/torrent-batch";
const ignoredPeerIps = new Set((process.env.IGNORED_PEER_IPS ?? "").split(",").map((ip) => ip.trim()).filter(Boolean));
const mediaRoot = (process.env.MEDIA_ROOT ?? "/media/plex").replace(/\/$/, "");
const moviesDir = process.env.MOVIES_DIR ?? `${mediaRoot}/Movies`;
const tvDir = process.env.TV_DIR ?? `${mediaRoot}/TV Shows`;
const diskUsagePath = process.env.DISK_USAGE_PATH ?? mediaRoot;
const maxTorrentBytes = 20 * 1024 * 1024;
const maxHtmlBytes = 2 * 1024 * 1024;
const configuredMetadataTimeout = Number.parseInt(process.env.TORPLEX_METADATA_TIMEOUT_SECONDS ?? "60", 10);
const metadataTimeoutSeconds = Number.isFinite(configuredMetadataTimeout)
  ? Math.min(300, Math.max(15, configuredMetadataTimeout))
  : 60;
const configuredMaxMapPeers = Number.parseInt(process.env.MAX_MAP_PEERS ?? "320", 10);
const maxMapPeers = Number.isFinite(configuredMaxMapPeers) && configuredMaxMapPeers > 0 ? configuredMaxMapPeers : 320;
const mapOriginLabel = (process.env.MAP_ORIGIN_LABEL ?? "SERVER").trim() || "SERVER";
const vpnInterface = (process.env.TORPLEX_VPN_INTERFACE ?? "").trim();
const vpnProvider = (process.env.TORPLEX_VPN_PROVIDER ?? "VPN").trim() || "VPN";
const vpnStatusUrl = (process.env.TORPLEX_VPN_STATUS_URL ?? "").trim();
const vpnRequired = !["0", "false", "no", "off"].includes((process.env.TORPLEX_REQUIRE_VPN ?? "true").trim().toLowerCase());
const privateSeedIps = new Set((process.env.PRIVATE_SEED_IPS ?? "").split(",").map((ip) => ip.trim()).filter(Boolean));
const privateSeedLabel = (process.env.PRIVATE_SEED_LABEL ?? "VM SEED").trim() || "VM SEED";
const progressSnapshots = new ProgressSnapshotStore(join(root, "progress-snapshots.json"));

type Item = {
  id: string;
  title: string;
  torrentFile?: string;
  magnetUri?: string;
  sourceUrl?: string;
  payloadName: string;
  totalBytes: number;
  fileCount?: number;
  selectFiles?: number[];
  selectedPaths?: string[];
  rightsAttestedAt?: string;
  ingest?: { requestId: string; workId: string; catalogKey: string; unitKeys: string[] };
  replacement?: {
    removeSuperseded: boolean;
  };
  postDownload?: {
    verifyStreams: boolean;
    scanForMalware: boolean;
    ensureEnglishSubtitles: boolean;
    verifyCanonicalMetadata: boolean;
    verifyArtwork: boolean;
    validateMetadataWithAi?: boolean;
    refreshPlex: boolean;
  };
  destination: { type: "movie" | "show"; path: string };
  organize?:
    | { strategy: "moveRoot"; seasonRenames?: Record<string, string>; fileRenames?: Record<string, string> }
    | { strategy: "mergeRoot"; targetSubdir?: string }
    | { strategy: "routeDirectories"; routes: Array<{ sourcePath: string; destinationPath: string }> }
    | { strategy: "singleFile"; source: string; finalName: string }
    | { strategy: "singleEpisode"; source: string; finalName: string }
    | { strategy: "routeFiles"; files: IngestFileRoute[] };
};

type Manifest = {
  createdAt: string;
  items: Item[];
};

type StateItem = {
  status?: string;
  startedAt?: string;
  completedAt?: string;
  failedAt?: string;
  error?: string;
  aiMetadataStatus?: string;
  aiMetadataSummary?: string;
  aiMetadataModel?: string;
  importStartedAt?: string;
  cancelledAt?: string;
  removedAt?: string;
  pausedAt?: string;
  controlReason?: string;
};

type State = {
  startedAt?: string;
  finishedAt?: string;
  currentItemId?: string | null;
  items?: Record<string, StateItem>;
};

type Peer = {
  ip: string;
  port: string;
  state: string;
  pid?: string;
  itemId?: string;
  bytesReceived?: number;
  infrastructure?: boolean;
  label?: string;
};

type PeerGeo = Peer & {
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  lat?: number;
  lon?: number;
  isp?: string;
  as?: string;
  active?: boolean;
  probing?: boolean;
  receiveRateBps?: number;
  lastSeenAt?: string;
  lastActiveAt?: string;
  ageSeconds?: number;
  lookupStatus: "mapped" | "unmapped";
};

type MapOrigin = {
  label: string;
  ip?: string;
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  lat: number;
  lon: number;
  lookupStatus: "mapped" | "fallback";
};

type VpnStatus = {
  required: boolean;
  configured: boolean;
  interface: string;
  interfaceUp: boolean;
  routeViaInterface: boolean;
  connected: boolean;
  verified: boolean;
  provider: string;
  failClosed: boolean;
  checkedAt: string;
  message: string;
  exit?: MapOrigin;
};

const byteUnits: Record<string, number> = {
  B: 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

const peerGeoCache = new Map<string, { expiresAt: number; value: PeerGeo }>();
const peerHistory = new Map<string, PeerGeo>();
let mapOriginCache: { expiresAt: number; value: MapOrigin } | null = null;
let vpnStatusCache: { expiresAt: number; value: VpnStatus } | null = null;
let peerGeoBlockedUntil = 0;
type PeerSnapshot = {
  updatedAt: string;
  origin: MapOrigin;
  relay?: MapOrigin;
  vpn: VpnStatus;
  peers: PeerGeo[];
  activeCount: number;
  probingCount: number;
  inactiveCount: number;
  aria2Connections: number;
  aria2Seeders: number;
};
let peerSnapshot: PeerSnapshot = {
  updatedAt: new Date(0).toISOString(),
  origin: { label: mapOriginLabel, lat: 39, lon: -98, lookupStatus: "fallback" },
  vpn: {
    required: vpnRequired,
    configured: Boolean(vpnInterface),
    interface: vpnInterface,
    interfaceUp: false,
    routeViaInterface: false,
    connected: false,
    verified: false,
    provider: vpnProvider,
    failClosed: vpnRequired,
    checkedAt: new Date(0).toISOString(),
    message: "VPN status has not been checked yet",
  },
  peers: [],
  activeCount: 0,
  probingCount: 0,
  inactiveCount: 0,
  aria2Connections: 0,
  aria2Seeders: 0,
};
let lastPeerRefresh = 0;
let peerRefreshPromise: Promise<PeerSnapshot> | null = null;
let diskUsageCache: { expiresAt: number; value: Awaited<ReturnType<typeof readDiskUsage>> } | null = null;
const magnetMetadataResolutions = new Map<string, Promise<{ bytes: Uint8Array; filename: string }>>();
const peerRefreshMs = 5_000;
const peerGeoTtlMs = 12 * 60 * 60 * 1000;
const peerHistoryTtlMs = 15 * 60 * 1000;
const activeStreamIntervalMs = 1_000;
const idleStreamIntervalMs = 5_000;
const streamHeartbeatMs = 30_000;

type BuildStatusOptions = {
  includeBatchLogTail?: boolean;
  includeLogs?: boolean;
  includeSystemTelemetry?: boolean;
};

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function readTail(path: string, maxBytes = 160_000): string {
  let fd: number | undefined;
  try {
    const stat = statSync(path);
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    fd = openSync(path, "r");
    const bytesRead = readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function textValue(value: unknown): string {
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return String(value ?? "");
}

function bdecode(bytes: Uint8Array) {
  const decoder = new TextDecoder();
  const parse = (offset: number): [unknown, number] => {
    const char = String.fromCharCode(bytes[offset]);
    if (char === "i") {
      const end = bytes.indexOf(101, offset);
      return [Number(decoder.decode(bytes.slice(offset + 1, end))), end + 1];
    }
    if (char === "l") {
      const values: unknown[] = [];
      let cursor = offset + 1;
      while (bytes[cursor] !== 101) {
        const [value, next] = parse(cursor);
        values.push(value);
        cursor = next;
      }
      return [values, cursor + 1];
    }
    if (char === "d") {
      const values: Record<string, unknown> = {};
      let cursor = offset + 1;
      while (bytes[cursor] !== 101) {
        const [key, keyNext] = parse(cursor);
        const [value, valueNext] = parse(keyNext);
        values[textValue(key)] = value;
        cursor = valueNext;
      }
      return [values, cursor + 1];
    }
    if (/\d/.test(char)) {
      let colon = offset;
      while (bytes[colon] !== 58) colon += 1;
      const length = Number(decoder.decode(bytes.slice(offset, colon)));
      const start = colon + 1;
      return [bytes.slice(start, start + length), start + length];
    }
    throw new Error(`Invalid torrent metadata at byte ${offset}`);
  };
  return parse(0)[0] as Record<string, unknown>;
}

function torrentMetadata(bytes: Uint8Array, filename: string) {
  const decoded = bdecode(bytes);
  const info = decoded.info as Record<string, unknown> | undefined;
  if (!info) throw new Error("Torrent is missing info dictionary");
  const payloadName = textValue(info.name || basename(filename, ".torrent"));
  const fileEntries = (Array.isArray(info.files)
    ? info.files.map((entry) => {
        const record = entry as Record<string, unknown>;
        const parts = Array.isArray(record.path) ? record.path.map(textValue) : [];
        return { path: parts.join("/"), length: Number(record.length) || 0 };
      })
    : [{ path: payloadName, length: Number(info.length) || 0 }])
    .map((entry, index) => ({ ...entry, index: index + 1 }));
  const totalBytes = fileEntries.reduce((sum, entry) => sum + entry.length, 0);
  return {
    filename,
    payloadName,
    totalBytes,
    fileCount: fileEntries.length,
    files: fileEntries,
    suggested: suggestManifestFields(payloadName, filename, fileEntries),
  };
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72) || "torrent-item";
}

function cleanTitle(value: string) {
  return value
    .replace(/\.(?=[A-Za-z0-9])/g, " ")
    .replace(/\b(complete|proper|repack|web-dl|webrip|bluray|brrip|x264|x265|hevc|h264|h265|aac|ddp?5?\.?1|atmos|multi|subs?|esubs|dv|hdr|dolby|vision|profile|mp4|mkv|1080p|2160p|720p|10bit|8bit)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function suggestManifestFields(payloadName: string, filename: string, files: Array<{ path: string; length: number }>) {
  const source = cleanTitle(payloadName || filename.replace(/\.torrent$/i, ""));
  const seasonMatch = source.match(/\bS(?:eason)?\s*0?(\d{1,2})\b/i) || filename.match(/\bS(?:eason)?\s*0?(\d{1,2})\b/i);
  const yearMatch = source.match(/\b(19\d{2}|20\d{2})\b/);
  const isShow = Boolean(seasonMatch || files.filter((entry) => /\.(mkv|mp4|m4v|avi)$/i.test(entry.path)).length > 2);
  const titleBase = source
    .replace(/\bS(?:eason)?\s*0?\d{1,2}\b/ig, "")
    .replace(/\bCOMPLETE\b/ig, "")
    .replace(/\s+/g, " ")
    .trim();
  const displayTitle = yearMatch && !titleBase.includes(yearMatch[1]) ? `${titleBase} (${yearMatch[1]})` : titleBase;
  const season = seasonMatch ? Number(seasonMatch[1]) : 1;
  const destinationRoot = isShow ? tvDir : moviesDir;
  const title = isShow ? `${displayTitle} S${String(season).padStart(2, "0")}` : displayTitle;
  return {
    id: slugify(title),
    title,
    mediaType: isShow ? "show" : "movie",
    destinationPath: `${destinationRoot}/${displayTitle || payloadName}`,
    organizeStrategy: isShow ? "mergeRoot" : "moveRoot",
    targetSubdir: isShow ? `Season ${season}` : "",
  };
}

function safeTorrentFilename(name: string) {
  const cleaned = basename(name).replace(/[^\w .()[\]{}+,&:;'!@#%=-]/g, "_").trim();
  return cleaned.toLowerCase().endsWith(".torrent") ? cleaned : `${cleaned || "upload"}.torrent`;
}

function isPrivateHostname(hostname: string) {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower.endsWith(".localhost");
}

function isPrivateIp(address: string) {
  const version = isIP(address);
  if (version === 0) return false;
  if (version === 6) {
    const lower = address.toLowerCase();
    return lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
  }
  const parts = address.split(".").map(Number);
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

async function assertFetchableSourceUrl(url: URL) {
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("URL must use http or https");
  if (url.username || url.password) throw new Error("URL cannot include credentials");
  if (isPrivateHostname(url.hostname)) throw new Error("URL cannot target localhost");
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => isPrivateIp(entry.address))) {
    throw new Error("URL cannot target private network addresses");
  }
}

function decodeHtmlEntities(value: string) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

function filenameFromResponse(url: URL, response: Response) {
  const disposition = response.headers.get("content-disposition") || "";
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return safeTorrentFilename(decodeURIComponent(encoded.replace(/^"|"$/g, "")));
    } catch {
      return safeTorrentFilename(encoded);
    }
  }
  const quoted = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  if (quoted) return safeTorrentFilename(quoted);
  const pathName = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) || "download.torrent");
  return safeTorrentFilename(pathName);
}

async function limitedResponseBytes(response: Response, maxBytes: number, tooLargeMessage: string) {
  const length = Number(response.headers.get("content-length") || 0);
  if (length > maxBytes) throw new Error(tooLargeMessage);
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(tooLargeMessage);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(tooLargeMessage);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function cancellableTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function cancellationError() {
  return new DOMException("Operation cancelled", "AbortError");
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancellationError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(cancellationError());
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
  });
}

async function fetchExternalSource(inputUrl: URL, signal?: AbortSignal) {
  let url = inputUrl;
  for (let redirect = 0; redirect < 6; redirect += 1) {
    await assertFetchableSourceUrl(url);
    const response = await fetch(url, {
      redirect: "manual",
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 Torplex/1.0",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/x-bittorrent,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
      signal: cancellableTimeoutSignal(signal, 15_000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("URL redirect is missing a location");
      url = new URL(location, url);
      continue;
    }
    return { url, response };
  }
  throw new Error("URL redirected too many times");
}

function sourceHttpError(response: Response) {
  if (response.headers.get("cf-mitigated") === "challenge") {
    return `URL returned HTTP ${response.status}: the site is presenting a Cloudflare browser challenge to this server. Open it in a browser and paste the magnet link or upload the .torrent file.`;
  }
  if (response.status === 403) {
    return "URL returned HTTP 403: the site blocked this server or requires an interactive browser challenge. Open it in a browser and paste the magnet link, or download and upload the .torrent file.";
  }
  return `URL returned HTTP ${response.status}`;
}

function looksLikeTorrentResponse(url: URL, response: Response) {
  const contentType = response.headers.get("content-type")?.toLowerCase() || "";
  const disposition = response.headers.get("content-disposition")?.toLowerCase() || "";
  return (
    url.pathname.toLowerCase().endsWith(".torrent") ||
    disposition.includes(".torrent") ||
    contentType.includes("application/x-bittorrent") ||
    contentType.includes("application/octet-stream")
  );
}

function extractTorrentSourceFromHtml(html: string, baseUrl: URL) {
  const decoded = decodeHtmlEntities(html);
  const magnet = decoded.match(/magnet:\?[^"'<>\s]+/i)?.[0];
  if (magnet) return { magnetUri: magnet };

  const hrefs = [...decoded.matchAll(/\bhref\s*=\s*(["'])(.*?)\1/gis)].map((match) => match[2]);
  const torrentHref = hrefs.find((href) => /\.torrent(?:[?#].*)?$/i.test(href) || /\.torrent[?#]/i.test(href));
  if (torrentHref) return { torrentUrl: new URL(torrentHref, baseUrl) };
  return null;
}

async function resolveSourceUrl(sourceUrl: string, signal?: AbortSignal) {
  if (isProwlarrSource(sourceUrl)) {
    const source = await resolveProwlarrSource(sourceUrl, signal);
    if ('magnetUri' in source) return { kind: 'magnet' as const, magnetUri: source.magnetUri, sourceUrl };
    return { kind: 'torrentUrl' as const, bytes: source.bytes, filename: source.filename, sourceUrl };
  }
  let inputUrl: URL;
  try {
    inputUrl = new URL(sourceUrl);
  } catch {
    throw new Error("URL is invalid");
  }

  const fetched = await fetchExternalSource(inputUrl, signal);
  const { url, response } = fetched;
  if (!response.ok) throw new Error(sourceHttpError(response));

  if (looksLikeTorrentResponse(url, response)) {
    const bytes = await limitedResponseBytes(response, maxTorrentBytes, "Torrent file is too large");
    if (!bytes.length) throw new Error("Torrent file is empty");
    return { kind: "torrentUrl" as const, bytes, filename: filenameFromResponse(url, response), sourceUrl, resolvedUrl: url.href };
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() || "";
  if (contentType && !contentType.includes("text/html") && !contentType.includes("text/plain")) {
    throw new Error("URL did not return a torrent file or an HTML page");
  }
  const htmlBytes = await limitedResponseBytes(response, maxHtmlBytes, "HTML page is too large");
  const html = new TextDecoder().decode(htmlBytes);
  const extracted = extractTorrentSourceFromHtml(html, url);
  if (!extracted) throw new Error("No magnet link or .torrent link found on that page");
  if (extracted.magnetUri) return { kind: "magnet" as const, magnetUri: extracted.magnetUri, sourceUrl, resolvedUrl: url.href };
  if (!extracted.torrentUrl) throw new Error("No .torrent link found on that page");

  const torrent = await fetchExternalSource(extracted.torrentUrl, signal);
  if (!torrent.response.ok) throw new Error(sourceHttpError(torrent.response).replace("URL returned", "Torrent link returned"));
  const bytes = await limitedResponseBytes(torrent.response, maxTorrentBytes, "Torrent file is too large");
  if (!bytes.length) throw new Error("Torrent file is empty");
  return {
    kind: "torrentUrl" as const,
    bytes,
    filename: filenameFromResponse(torrent.url, torrent.response),
    sourceUrl,
    resolvedUrl: torrent.url.href,
  };
}

function magnetMetadata(uri: string) {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("Magnet link is invalid");
  }
  if (url.protocol !== "magnet:") throw new Error("Magnet link must start with magnet:");
  const xt = url.searchParams.getAll("xt").find((value) => /^urn:btih:[a-z0-9]+$/i.test(value));
  if (!xt) throw new Error("Magnet link is missing a btih hash");
  const hash = xt.split(":").at(-1) ?? "";
  if (!/^[a-z0-9]{32,40}$/i.test(hash)) throw new Error("Magnet link has an invalid btih hash");
  const displayName = url.searchParams.get("dn")?.trim() || `Magnet ${hash.slice(0, 12)}`;
  const suggested = suggestManifestFields(displayName, `${displayName}.torrent`, []);
  return {
    magnetUri: uri,
    hash,
    filename: "",
    payloadName: displayName,
    totalBytes: 0,
    fileCount: 0,
    files: [],
    suggested,
  };
}

async function resolveMagnetTorrent(
  uri: string,
  hash: string,
  inactivityTimeoutSeconds = metadataTimeoutSeconds,
  signal?: AbortSignal,
) {
  const normalizedHash = hash.toLowerCase();
  const metadataDir = join(root, "torrent-metadata", normalizedHash);
  const filename = "metadata.torrent";
  const torrentPath = join(metadataDir, filename);
  if (existsSync(torrentPath)) {
    if (signal?.aborted) throw cancellationError();
    const bytes = new Uint8Array(readFileSync(torrentPath));
    if (bytes.length && bytes.length <= maxTorrentBytes) return { bytes, filename };
  }
  const pending = magnetMetadataResolutions.get(normalizedHash);
  if (pending) return await waitWithSignal(pending, signal);

  const resolution = (async () => {
    await mkdir(metadataDir, { recursive: true });
    await new Promise<string>((resolve, reject) => {
      if (signal?.aborted) return reject(cancellationError());
      const child = spawn("aria2c", [
        `--dir=${metadataDir}`,
        "--bt-metadata-only=true",
        "--bt-save-metadata=true",
        ...aria2NetworkPolicyArgs(),
        "--bt-enable-lpd=false",
        "--enable-dht=true",
        "--enable-peer-exchange=true",
        "--file-allocation=none",
        "--summary-interval=0",
        "--console-log-level=warn",
        "--connect-timeout=15",
        "--timeout=15",
        `--bt-stop-timeout=${inactivityTimeoutSeconds}`,
        `--dht-file-path=${join(metadataDir, "dht.dat")}`,
        `--dht-file-path6=${join(metadataDir, "dht6.dat")}`,
        uri,
      ], { stdio: ["ignore", "pipe", "pipe"] });
      let log = "";
      let settled = false;
      const collect = (chunk: Buffer) => {
        log = `${log}${chunk.toString("utf8")}`.slice(-16_000);
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      const timeout = setTimeout(() => child.kill("SIGTERM"), (inactivityTimeoutSeconds + 20) * 1000);
      const onAbort = () => child.kill("SIGTERM");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("close", (code, childSignal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) return reject(cancellationError());
        if (code === 0) resolve(log);
        else if (code === 7 || childSignal === "SIGTERM") {
          reject(new Error(`No connected peer supplied this magnet's file list within ${inactivityTimeoutSeconds} seconds. The reported swarm may be stale; retry later or use another source.`));
        }
        else reject(new Error(`aria2c metadata lookup ${childSignal ? `was stopped by ${childSignal}` : `exited ${code}`}${log ? `: ${log.trim().split("\n").at(-1)}` : ""}`));
      });
    });
    if (signal?.aborted) throw cancellationError();
    if (!existsSync(torrentPath)) {
      const resolvedFilename = (await readdir(metadataDir)).find((entry) => entry.toLowerCase().endsWith(".torrent"));
      if (!resolvedFilename) {
        throw new Error("No connected peer supplied this magnet's file list. The torrent may be inactive; retry later or upload its .torrent file.");
      }
      await rename(join(metadataDir, resolvedFilename), torrentPath);
    }
    const bytes = new Uint8Array(readFileSync(torrentPath));
    if (!bytes.length) throw new Error("Resolved magnet metadata is empty");
    if (bytes.length > maxTorrentBytes) throw new Error("Resolved magnet metadata is too large");
    return { bytes, filename };
  })();
  magnetMetadataResolutions.set(normalizedHash, resolution);
  try {
    return await waitWithSignal(resolution, signal);
  } finally {
    magnetMetadataResolutions.delete(normalizedHash);
  }
}

async function saveManifest(manifest: Manifest) {
  const path = join(root, "manifest.json");
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(manifest, null, 2));
  await rename(tmp, path);
}

async function saveState(state: State) {
  const path = join(root, "state.json");
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, path);
}

function parseAmount(value: string, unit: string): number {
  return Number(value) * (byteUnits[unit] ?? 1);
}

function parseRateBytesPerSecond(rate: string): number {
  const match = String(rate || "").match(/^([0-9.]+)(B|KiB|MiB|GiB|TiB)$/);
  return match ? parseAmount(match[1], match[2]) : 0;
}

function formatRateBytesPerSecond(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytesPerSecond;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)}${units[unit]}`;
}

function formatEtaSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const rounded = Math.max(1, Math.round(seconds));
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m${secs}s`;
  return `${secs}s`;
}

export function parseProgress(log: string) {
  const clean = log.replace(/\x1b\[[0-9;]*[mK]/g, "");
  const lines = clean.split(/[\r\n]+/).filter(Boolean);
  const progressLines = lines.filter((line) => line.includes("[#") && line.includes("/") && line.includes("("));
  const line = progressLines.at(-1) ?? "";
  const checksum = line.match(
    /\[Checksum:#\w+\s+([0-9.]+)(B|KiB|MiB|GiB|TiB)\/([0-9.]+)(B|KiB|MiB|GiB|TiB)\((\d+)%\)\]/,
  );
  const verification = checksum
    ? {
        phase: "verifying",
        verificationBytes: parseAmount(checksum[1], checksum[2]),
        verificationTotalBytes: parseAmount(checksum[3], checksum[4]),
        verificationPercent: Number(checksum[5]),
      }
    : { phase: "downloading", verificationBytes: 0, verificationTotalBytes: 0, verificationPercent: 0 };
  const match = line.match(
    /\[#\w+\s+([0-9.]+)(B|KiB|MiB|GiB|TiB)\/([0-9.]+)(B|KiB|MiB|GiB|TiB)\((\d+)%\)/,
  );
  const connections = Number(line.match(/\bCN:(\d+)/)?.[1] ?? 0);
  const seeders = Number(line.match(/\bSD:(\d+)/)?.[1] ?? 0);
  if (!match) {
    return { line, downloadedBytes: 0, totalBytes: 0, percent: 0, rate: "", eta: "", connections, seeders, ...verification };
  }
  const rate = line.match(/\bDL:([^\s\]]+)/)?.[1] ?? "";
  const eta = line.match(/\bETA:([^\]\s]+)/)?.[1] ?? "";
  return {
    line,
    downloadedBytes: parseAmount(match[1], match[2]),
    totalBytes: parseAmount(match[3], match[4]),
    percent: Number(match[5]),
    rate,
    eta,
    connections,
    seeders,
    ...verification,
  };
}

function completedProgress(totalBytes: number) {
  return {
    line: "",
    downloadedBytes: totalBytes,
    totalBytes,
    percent: totalBytes ? 100 : 0,
    rate: "",
    eta: "",
    connections: 0,
    seeders: 0,
    phase: "completed",
    verificationBytes: 0,
    verificationTotalBytes: 0,
    verificationPercent: 0,
  };
}

function pendingProgress(totalBytes: number) {
  return {
    line: "",
    downloadedBytes: 0,
    totalBytes,
    percent: 0,
    rate: "",
    eta: "",
    connections: 0,
    seeders: 0,
    phase: "pending",
    verificationBytes: 0,
    verificationTotalBytes: 0,
    verificationPercent: 0,
  };
}

function readDiskUsage() {
  const proc = Bun.spawnSync(["df", "-h", diskUsagePath]);
  const text = proc.stdout.toString().trim();
  const line = text.split(/\r?\n/)[1] ?? "";
  const parts = line.trim().split(/\s+/);
  return {
    filesystem: parts[0] ?? "",
    size: parts[1] ?? "",
    used: parts[2] ?? "",
    available: parts[3] ?? "",
    usePercent: parts[4] ?? "",
    mount: parts[5] ?? "",
  };
}

async function diskUsage() {
  if (diskUsageCache && diskUsageCache.expiresAt > Date.now()) return diskUsageCache.value;
  const value = readDiskUsage();
  diskUsageCache = { expiresAt: Date.now() + 5_000, value };
  return value;
}

function parseRemoteAddress(value: string): { ip: string; port: string } | null {
  if (value.startsWith("[")) {
    const match = value.match(/^\[([^\]]+)\]:(\d+)$/);
    return match ? { ip: match[1], port: match[2] } : null;
  }
  const match = value.match(/^(.+):(\d+)$/);
  return match ? { ip: match[1], port: match[2] } : null;
}

function isPublicIp(ip: string) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const parts = ip.split(".").map(Number);
  if (parts.some((part) => part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return !(
    a === 10 ||
    a === 127 ||
    a === 0 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function aria2ProcessItems() {
  const processes = new Map<string, string>();
  let proc;
  try {
    proc = Bun.spawnSync(["ps", "-eo", "pid=,args="]);
  } catch {
    return processes;
  }
  if (proc.exitCode !== 0) return processes;
  for (const line of proc.stdout.toString().split(/\r?\n/)) {
    if (!line.includes("aria2c") || !line.includes("/staging/")) continue;
    const pid = line.trim().match(/^(\d+)/)?.[1];
    const itemId = line.match(/\/staging\/([^/\s]+)/)?.[1];
    if (pid && itemId) processes.set(pid, itemId);
  }
  return processes;
}

function killAria2ForItem(itemId: string) {
  const processes = aria2ProcessItems();
  const pids = [...processes.entries()]
    .filter(([, processItemId]) => processItemId === itemId)
    .map(([pid]) => pid);
  for (const pid of pids) {
    Bun.spawnSync(["kill", "-TERM", pid]);
  }
  if (pids.length) {
    Bun.spawnSync(["sleep", "0.4"]);
    for (const pid of pids) {
      const alive = Bun.spawnSync(["kill", "-0", pid]);
      if (alive.exitCode === 0) Bun.spawnSync(["kill", "-KILL", pid]);
    }
  }
  return pids;
}

async function removeItemArtifacts(item: Item) {
  await rm(join(root, "staging", item.id), { recursive: true, force: true });
  await rm(join(root, "logs", `${item.id}.log`), { force: true });
  if (item.torrentFile) await rm(join(root, "torrents", item.torrentFile), { force: true });
}

async function retainRemovalHold(id: string) {
  const directory = join(root, 'control', 'hold');
  await mkdir(directory, { recursive: true });
  const path = join(directory, id);
  const existing = readJson<any>(path, null);
  if (existing && existing.kind !== 'operator-remove') throw new Error('This transfer is held by another operation');
  if (existing) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ kind: 'operator-remove', operation: `remove-${randomUUID()}`, removedAt: new Date().toISOString() }), { mode: 0o600 });
  await rename(temporary, path);
}

/** Only a new validated enqueue can release an intentional removal. The runner never clears it. */
async function releaseRemovalForApprovedEnqueue(id: string) {
  const path = join(root, 'control', 'hold', id);
  if (readJson<any>(path, null)?.kind !== 'operator-remove') return;
  const state = readJson<State>(join(root, 'state.json'), { items: {} });
  state.items ||= {};
  state.items[id] = { status: 'pending', controlReason: 'Explicitly queued again after intentional removal' };
  await saveState(state);
  await rm(path, { force: true });
}

export async function removeTorrentItem(id: string) {
  return withManifestLock(root, async () => {
    const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: new Date().toISOString(), items: [] });
    const item = manifest.items.find((entry) => entry.id === id);
    if (!item) throw new Error(`No torrent item found for ${id}`);
    const priorState = readJson<State>(join(root, 'state.json'), {items:{}}).items?.[id];
    const removalHold = readJson<any>(join(root, 'control', 'hold', id), null);
    if (removalHold && removalHold.kind !== 'operator-remove' || priorState?.status === 'organizing' || priorState?.importStartedAt) throw new Error('This transfer is held or recovering an import; finish that operation before removing it');
    // The runner may still hold a pre-removal manifest snapshot. Publish a durable stop
    // before erasing queue state so that snapshot can never become fresh download intent.
    await retainRemovalHold(id);
    const killedPids = killAria2ForItem(id);
    manifest.items = manifest.items.filter((entry) => entry.id !== id);
    await saveManifest(manifest);

    const state = readJson<State>(join(root, "state.json"), { items: {} });
    if (!state.items) state.items = {};
    const removedAt = new Date().toISOString();
    state.items[id] = { status: 'failed', cancelledAt: removedAt, removedAt, error: 'Intentionally removed from Torplex' };
    if (state.currentItemId === id) state.currentItemId = null;
    await saveState(state);
    await removeItemArtifacts(item);
    progressSnapshots.delete(id);

    for (const [key, peer] of peerHistory.entries()) {
      if (peer.itemId === id || key.startsWith(`${id}:`)) peerHistory.delete(key);
    }

    return { ok: true, item, killedPids };
  });
}

export async function clearCompletedItems() {
  return withManifestLock(root, async () => {
    const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: new Date().toISOString(), items: [] });
    const state = readJson<State>(join(root, "state.json"), { items: {} });
    const stateItems = state.items ?? {};
    const completed = manifest.items.filter((item) => stateItems[item.id]?.status === "completed");
    if (!completed.length) return { ok: true, cleared: 0, items: [] };

    // Clearing fulfilled rows must not turn a cached scheduler snapshot into a pending download.
    for (const item of completed) await retainRemovalHold(item.id);
    const completedIds = new Set(completed.map((item) => item.id));
    manifest.items = manifest.items.filter((item) => !completedIds.has(item.id));
    await saveManifest(manifest);

    state.items = { ...stateItems };
    for (const id of completedIds) state.items[id] = { ...stateItems[id], status: 'completed', removedAt: new Date().toISOString() };
    if (state.currentItemId && completedIds.has(state.currentItemId)) state.currentItemId = null;
    await saveState(state);

    for (const item of completed) {
      progressSnapshots.delete(item.id);
      await rm(join(root, "logs", `${item.id}.log`), { force: true });
      if (item.torrentFile) await rm(join(root, "torrents", item.torrentFile), { force: true });
    }

    return { ok: true, cleared: completed.length, items: completed };
  });
}

export async function reorderQueueItems(ids: unknown) {
  return withManifestLock(root, async () => {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id.trim())) {
      throw new Error("Queue order must be an array of item ids");
    }

    const requestedIds = ids.map((id) => id.trim());
    if (new Set(requestedIds).size !== requestedIds.length) throw new Error("Queue order contains duplicate item ids");

    const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: new Date().toISOString(), items: [] });
    const state = readJson<State>(join(root, "state.json"), { items: {} });
    const stateItems = state.items ?? {};
    if (manifest.items.some(item=>transferIsHeld(root,item.id) || stateItems[item.id]?.importStartedAt)) throw new Error('A transfer handoff, pause or import recovery is in progress; wait before reordering the queue');
    const queueItems = manifest.items.filter((item) => {
      const status = stateItems[item.id]?.status ?? "pending";
      return status === "active" || status === "organizing" || status === "pending";
    });
    const queueIds = queueItems.map((item) => item.id);
    const requestedSet = new Set(requestedIds);

    if (requestedIds.length !== queueIds.length || queueIds.some((id) => !requestedSet.has(id))) {
      throw new Error("The queue changed; refresh and try again");
    }

    const runningItems = queueItems.filter((item) => {
      const status = stateItems[item.id]?.status;
      return status === "active" || status === "organizing";
    });
    const desiredRunningIds = new Set(requestedIds.slice(0, runningItems.length));
    const preemptedItems = runningItems.filter((item) => !desiredRunningIds.has(item.id));
    if (preemptedItems.some((item) => stateItems[item.id]?.status === "organizing")) {
      throw new Error("An item is being organized; wait for it to finish before changing the active priority");
    }

    const processItems = aria2ProcessItems();
    for (const item of preemptedItems) {
      if (![...processItems.values()].includes(item.id)) {
        throw new Error(`The active process for ${item.title} changed; refresh and try again`);
      }
    }

    const queueById = new Map(queueItems.map((item) => [item.id, item]));
    const reordered = requestedIds.map((id) => queueById.get(id)!);
    const queueSet = new Set(queueIds);
    let queueIndex = 0;
    manifest.items = manifest.items.map((item) => (queueSet.has(item.id) ? reordered[queueIndex++] : item));

    const preemptDir = join(root, "control", "preempt");
    if (preemptedItems.length) {
      await mkdir(preemptDir, { recursive: true });
      for (const item of preemptedItems) await writeFile(join(preemptDir, item.id), new Date().toISOString());
    }
    try {
      await saveManifest(manifest);
    } catch (error) {
      for (const item of preemptedItems) await rm(join(preemptDir, item.id), { force: true });
      throw error;
    }
    for (const item of preemptedItems) killAria2ForItem(item.id);

    return { ok: true, ids: requestedIds, preemptedIds: preemptedItems.map((item) => item.id) };
  });
}

function peerKey(peer: Pick<Peer, "ip" | "port" | "pid" | "itemId">) {
  return `${peer.itemId || peer.pid || "unknown"}:${peer.ip}:${peer.port}`;
}

function connectedPeers(): Peer[] {
  const processes = aria2ProcessItems();
  let proc;
  try {
    proc = Bun.spawnSync(["ss", "-Htinp"]);
  } catch {
    return [];
  }
  if (proc.exitCode !== 0) return [];
  const lines = proc.stdout.toString().split(/\r?\n/);
  const peers = new Map<string, Peer>();
  let current: Peer | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) {
      if (current) {
        const bytesReceived = Number(line.match(/\bbytes_received:(\d+)/)?.[1]);
        if (Number.isFinite(bytesReceived)) current.bytesReceived = bytesReceived;
      }
      continue;
    }
    current = null;
    if (!line.includes("aria2c")) continue;
    const parts = line.trim().split(/\s+/);
    const state = parts[0] ?? "";
    const remote = parseRemoteAddress(parts[4] ?? "");
    if (!remote || !isPublicIp(remote.ip)) continue;
    if (ignoredPeerIps.has(remote.ip)) continue;
    const pid = line.match(/\bpid=(\d+)/)?.[1];
    const infrastructure = privateSeedIps.has(remote.ip);
    current = {
      ip: remote.ip,
      port: remote.port,
      state,
      ...(pid ? { pid, itemId: processes.get(pid) } : {}),
      ...(infrastructure ? { infrastructure: true, label: privateSeedLabel } : {}),
    };
    peers.set(peerKey(current), current);
  }
  return [...peers.values()].slice(0, maxMapPeers);
}

function markPeerActivity(peer: PeerGeo, nowMs: number): PeerGeo {
  const previous = peerHistory.get(peerKey(peer));
  const active = peer.state === "ESTAB";
  const probing = !active && peer.state !== "";
  const previousBytes = previous?.bytesReceived;
  const previousSeen = previous?.lastSeenAt ? Date.parse(previous.lastSeenAt) : 0;
  const elapsedSeconds = previousSeen ? Math.max(0.001, (nowMs - previousSeen) / 1000) : 0;
  const receivedDelta =
    Number.isFinite(peer.bytesReceived) && Number.isFinite(previousBytes)
      ? Math.max(0, Number(peer.bytesReceived) - Number(previousBytes))
      : 0;
  const receiveRateBps = elapsedSeconds ? receivedDelta / elapsedSeconds : previous?.receiveRateBps ?? 0;
  return {
    ...previous,
    ...peer,
    active,
    probing,
    receiveRateBps,
    lastSeenAt: new Date(nowMs).toISOString(),
    lastActiveAt: active ? new Date(nowMs).toISOString() : previous?.lastActiveAt,
    ageSeconds: 0,
  };
}

function peerGeoValue(peer: Peer, data: Record<string, unknown>): PeerGeo {
  return {
    ...peer,
    country: String(data.country ?? ""),
    countryCode: String(data.countryCode ?? ""),
    region: String(data.regionName ?? ""),
    city: String(data.city ?? ""),
    lat: Number(data.lat),
    lon: Number(data.lon),
    isp: String(data.isp ?? ""),
    as: String(data.as ?? ""),
    lookupStatus: "mapped",
  };
}

async function lookupPeers(peers: Peer[]): Promise<PeerGeo[]> {
  const nowMs = Date.now();
  const missingIps = [...new Set(peers
    .map((peer) => peer.ip)
    .filter((ip) => !peerGeoCache.get(ip) || Number(peerGeoCache.get(ip)?.expiresAt) <= nowMs))];

  if (missingIps.length && nowMs >= peerGeoBlockedUntil) {
    const fields = "status,country,countryCode,regionName,city,lat,lon,isp,as,query";
    for (let offset = 0; offset < missingIps.length; offset += 100) {
      const chunk = missingIps.slice(offset, offset + 100);
      try {
        const response = await fetch(`http://ip-api.com/batch?fields=${fields}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(chunk),
          signal: AbortSignal.timeout(5_000),
        });
        const remaining = Number(response.headers.get("x-rl"));
        const retrySeconds = Number(response.headers.get("x-ttl"));
        if (remaining === 0 && Number.isFinite(retrySeconds)) {
          peerGeoBlockedUntil = Date.now() + Math.max(1, retrySeconds) * 1000;
        }
        if (!response.ok) throw new Error(`Peer geolocation returned HTTP ${response.status}`);
        const rows = (await response.json()) as Array<Record<string, unknown>>;
        for (const data of rows) {
          const ip = String(data.query ?? "");
          if (!ip || data.status !== "success") continue;
          const peer = peers.find((entry) => entry.ip === ip);
          if (!peer) continue;
          peerGeoCache.set(ip, { expiresAt: Date.now() + peerGeoTtlMs, value: peerGeoValue(peer, data) });
        }
      } catch {
        for (const ip of chunk) {
          if (peerGeoCache.has(ip)) continue;
          const peer = peers.find((entry) => entry.ip === ip);
          if (peer) {
            peerGeoCache.set(ip, {
              expiresAt: Date.now() + 60_000,
              value: { ...peer, lookupStatus: "unmapped" },
            });
          }
        }
      }
      if (Date.now() < peerGeoBlockedUntil) break;
    }
  }

  return peers.map((peer) => {
    const cached = peerGeoCache.get(peer.ip);
    return cached ? { ...cached.value, ...peer } : { ...peer, lookupStatus: "unmapped" };
  });
}

function configuredMapOrigin(): MapOrigin | null {
  const configuredLat = process.env.MAP_ORIGIN_LAT?.trim() ? Number(process.env.MAP_ORIGIN_LAT) : Number.NaN;
  const configuredLon = process.env.MAP_ORIGIN_LON?.trim() ? Number(process.env.MAP_ORIGIN_LON) : Number.NaN;
  if (Number.isFinite(configuredLat) && Number.isFinite(configuredLon)) {
    return {
      label: mapOriginLabel,
      ...(process.env.MAP_ORIGIN_IP ? { ip: process.env.MAP_ORIGIN_IP } : {}),
      lat: configuredLat,
      lon: configuredLon,
      lookupStatus: "mapped",
    };
  }
  return null;
}

function mapLocationFromPayload(data: Record<string, unknown>, label: string): MapOrigin | null {
  const lat = Number(data.latitude ?? data.lat);
  const lon = Number(data.longitude ?? data.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    label,
    ...(data.ip || data.query ? { ip: String(data.ip ?? data.query) } : {}),
    country: String(data.country ?? ""),
    countryCode: String(data.country_code ?? data.countryCode ?? ""),
    region: String(data.region ?? data.regionName ?? ""),
    city: String(data.city ?? ""),
    lat,
    lon,
    lookupStatus: "mapped",
  };
}

async function egressMapLocation(): Promise<MapOrigin> {
  if (mapOriginCache && mapOriginCache.expiresAt > Date.now()) return mapOriginCache.value;
  const fallback: MapOrigin = { label: `${vpnProvider.toUpperCase()} EXIT`, lat: 39, lon: -98, lookupStatus: "fallback" };
  try {
    const fields = "status,country,countryCode,regionName,city,lat,lon,query";
    const response = await fetch(`http://ip-api.com/json/?fields=${fields}`, { signal: AbortSignal.timeout(5_000) });
    const data = (await response.json()) as Record<string, unknown>;
    if (response.ok && data.status === "success") {
      const location = mapLocationFromPayload(data, `${vpnProvider.toUpperCase()} EXIT`);
      if (location) {
        mapOriginCache = { expiresAt: Date.now() + 60_000, value: location };
        return location;
      }
    }
  } catch {
    // A central-US fallback keeps the map usable during a geolocation outage.
  }
  mapOriginCache = { expiresAt: Date.now() + 60_000, value: fallback };
  return fallback;
}

async function routeUsesVpnInterface(): Promise<boolean> {
  if (!vpnInterface || !/^[a-zA-Z0-9_.:-]+$/.test(vpnInterface)) return false;
  return await new Promise<boolean>((resolve) => {
    const child = spawn("ip", ["-json", "route", "get", "1.1.1.1"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 64_000) child.kill("SIGKILL");
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("close", () => {
      clearTimeout(timer);
      try {
        const routes = JSON.parse(output) as Array<{ dev?: string }>;
        resolve(routes.some((route) => route.dev === vpnInterface));
      } catch {
        resolve(false);
      }
    });
  });
}

function vpnInterfaceIsUp() {
  if (!vpnInterface || !/^[a-zA-Z0-9_.:-]+$/.test(vpnInterface)) return false;
  try {
    const state = readFileSync(`/sys/class/net/${vpnInterface}/operstate`, "utf8").trim();
    return state !== "down" && state !== "notpresent";
  } catch {
    return false;
  }
}

async function vpnStatus(): Promise<VpnStatus> {
  if (vpnStatusCache && vpnStatusCache.expiresAt > Date.now()) return vpnStatusCache.value;
  const checkedAt = new Date().toISOString();
  const configured = Boolean(vpnInterface);
  const interfaceUp = vpnInterfaceIsUp();
  const routeViaInterface = interfaceUp ? await routeUsesVpnInterface() : false;
  let verified = false;
  let exit: MapOrigin | undefined;
  let providerMessage = "";

  if (interfaceUp && routeViaInterface && vpnStatusUrl) {
    try {
      const response = await fetch(vpnStatusUrl, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      const data = (await response.json()) as Record<string, unknown>;
      const providerAssertion = typeof data.mullvad_exit_ip === "boolean" ? data.mullvad_exit_ip : true;
      verified = response.ok && providerAssertion;
      const city = String(data.city ?? "").trim();
      const relayLabel = city
        ? `${vpnProvider.toUpperCase()} · ${city.toUpperCase()}`
        : `${vpnProvider.toUpperCase()} EXIT`;
      exit = mapLocationFromPayload(data, relayLabel) ?? undefined;
      if (!providerAssertion) providerMessage = `${vpnProvider} reports that this is not one of its exit addresses`;
    } catch {
      providerMessage = `${vpnProvider} verification endpoint is unavailable`;
    }
  } else if (interfaceUp && routeViaInterface) {
    const located = await egressMapLocation();
    exit = located.lookupStatus === "mapped" ? located : undefined;
  }

  if (!exit && interfaceUp && routeViaInterface) {
    const located = await egressMapLocation();
    exit = located.lookupStatus === "mapped" ? located : undefined;
  }

  const connected = interfaceUp && routeViaInterface;
  const message = !configured
    ? "VPN interface is not configured"
    : !interfaceUp
      ? `${vpnInterface} is unavailable`
      : !routeViaInterface
        ? `Torplex traffic is not routed through ${vpnInterface}`
        : providerMessage || (verified ? `${vpnProvider} exit verified` : `Traffic is routed through ${vpnInterface}`);
  const value: VpnStatus = {
    required: vpnRequired,
    configured,
    interface: vpnInterface,
    interfaceUp,
    routeViaInterface,
    connected,
    verified,
    provider: vpnProvider,
    failClosed: vpnRequired,
    checkedAt,
    message,
    ...(exit ? { exit } : {}),
  };
  vpnStatusCache = { expiresAt: Date.now() + (connected ? 30_000 : 8_000), value };
  return value;
}

async function mapOrigin(): Promise<MapOrigin> {
  const configured = configuredMapOrigin();
  if (configured) return configured;
  if (!vpnInterface) {
    const direct = await egressMapLocation();
    return { ...direct, label: mapOriginLabel };
  }
  return { label: mapOriginLabel, lat: 39, lon: -98, lookupStatus: "fallback" };
}

async function refreshSwarmPeers(stats?: { connections?: number; seeders?: number }): Promise<PeerSnapshot> {
  const nowMs = Date.now();
  const peers = connectedPeers();
  const activeKeys = new Set(peers.map(peerKey));
  const [locatedPeers, origin, vpn] = await Promise.all([lookupPeers(peers), mapOrigin(), vpnStatus()]);
  for (const peer of locatedPeers) {
    peerHistory.set(peerKey(peer), markPeerActivity(peer, nowMs));
  }

  for (const [key, peer] of peerHistory) {
    const seenMs = peer.lastSeenAt ? Date.parse(peer.lastSeenAt) : 0;
    if (nowMs - seenMs > peerHistoryTtlMs) {
      peerHistory.delete(key);
      continue;
    }
    if (!activeKeys.has(key)) {
      peerHistory.set(key, {
        ...peer,
        active: false,
        probing: false,
        receiveRateBps: 0,
        ageSeconds: Math.max(0, Math.round((nowMs - seenMs) / 1000)),
      });
    }
  }

  const history = [...peerHistory.values()].sort((a, b) => {
    if (Boolean(a.infrastructure) !== Boolean(b.infrastructure)) return a.infrastructure ? -1 : 1;
    const aRank = a.active ? 0 : a.probing ? 1 : 2;
    const bRank = b.active ? 0 : b.probing ? 1 : 2;
    if (aRank !== bRank) return aRank - bRank;
    return Date.parse(b.lastSeenAt ?? "") - Date.parse(a.lastSeenAt ?? "");
  });
  const displayedPeers = history.slice(0, maxMapPeers);

  peerSnapshot = {
    updatedAt: new Date().toISOString(),
    origin,
    ...(vpn.connected && vpn.exit ? { relay: vpn.exit } : {}),
    vpn,
    peers: displayedPeers,
    activeCount: displayedPeers.filter((peer) => peer.active).length,
    probingCount: displayedPeers.filter((peer) => peer.probing).length,
    inactiveCount: displayedPeers.filter((peer) => !peer.active && !peer.probing).length,
    aria2Connections: stats?.connections ?? 0,
    aria2Seeders: stats?.seeders ?? 0,
  };
  lastPeerRefresh = Date.now();
  return peerSnapshot;
}

async function swarmPeers(stats?: { connections?: number; seeders?: number }) {
  if (Date.now() - lastPeerRefresh < peerRefreshMs) return peerSnapshot;
  if (!peerRefreshPromise) {
    peerRefreshPromise = refreshSwarmPeers(stats).finally(() => {
      peerRefreshPromise = null;
    });
  }
  return await peerRefreshPromise;
}

async function listLogs() {
  try {
    return (await readdir(join(root, "logs"))).filter((name) => name.endsWith(".log"));
  } catch {
    return [];
  }
}

export async function buildStatus(options: BuildStatusOptions = {}) {
  const includeBatchLogTail = options.includeBatchLogTail ?? true;
  const includeLogs = options.includeLogs ?? true;
  const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: "", items: [] });
  const state = readJson<State>(join(root, "state.json"), {});
  const stateItems = state.items ?? {};
  let completedBytes = 0;
  let activeBytes = 0;
  let retainedBytes = 0;
  let activeTotalBytes = 0;
  let activeRateBytesPerSecond = 0;
  let activeConnections = 0;
  let activeSeeders = 0;

  const items = manifest.items.map((item) => {
    const itemState = stateItems[item.id] ?? {};
    const destinationExists = existsSync(item.destination.path);
    // Completion records fulfilled intent; deleting media later does not queue it again.
    const status = itemState.status ?? "pending";
    const holdPath = join(root, "control", "hold", item.id);
    const held = status === "pending" && existsSync(holdPath);
    const hold = held ? readJson<{ kind?: string } | null>(holdPath, null) : null;
    const queueState: "queued" | "paused" | "held" | undefined = status !== "pending" ? undefined
      : !held ? "queued" : hold?.kind === "operator-pause" ? "paused" : "held";
    const queueReason = queueState === "queued" ? "Waiting for an available download slot"
      : queueState === "paused" ? "Paused by request"
      : queueState === "held" ? "Waiting for a download change to finish" : undefined;
    const hasPartialDownload = status === "pending" && existsSync(join(root, "staging", item.id));
    const shouldReadProgressLog = status === "active" || status === "organizing" || status === "failed" || hasPartialDownload;
    const currentProgress = shouldReadProgressLog
      ? parseProgress(readTail(join(root, "logs", `${item.id}.log`)))
      : status === "completed"
        ? completedProgress(item.totalBytes)
        : pendingProgress(item.totalBytes);
    const retainProgress = status !== "completed" && (hasPartialDownload || status === "active" || status === "organizing" || status === "failed");
    const retainedProgress = progressSnapshots.reconcile(item.id, item.totalBytes, currentProgress, retainProgress);
    const progress = status === "pending"
      ? { ...retainedProgress, rate: "", eta: "", connections: 0, seeders: 0, phase: "waiting" }
      : retainedProgress;
    const effectiveTotalBytes = item.totalBytes || progress.totalBytes;
    if (status === "completed") {
      completedBytes += effectiveTotalBytes;
    } else if (status === "active" || status === "organizing") {
      activeBytes += Math.min(progress.downloadedBytes, effectiveTotalBytes || progress.downloadedBytes);
      activeTotalBytes += effectiveTotalBytes;
      activeConnections += progress.connections;
      activeSeeders += progress.seeders;
    } else {
      retainedBytes += Math.min(progress.downloadedBytes, effectiveTotalBytes || progress.downloadedBytes);
    }
    return {
      ...item,
      totalBytes: effectiveTotalBytes,
      status,
      queueState,
      queueReason,
      pausedAt: itemState.pausedAt,
      controlReason: itemState.controlReason,
      startedAt: itemState.startedAt,
      completedAt: itemState.completedAt,
      failedAt: itemState.failedAt,
      error: itemState.error,
      aiMetadataStatus: itemState.aiMetadataStatus,
      aiMetadataSummary: itemState.aiMetadataSummary,
      aiMetadataModel: itemState.aiMetadataModel,
      progress,
      destinationExists,
    };
  });

  const totalBytes = items.reduce((sum, item) => sum + (item.totalBytes || item.progress.totalBytes), 0);
  const swarm = options.includeSystemTelemetry === false
    ? {...peerSnapshot,peers:Date.now()-lastPeerRefresh<peerRefreshMs?peerSnapshot.peers:[]}
    : await swarmPeers({ connections: activeConnections, seeders: activeSeeders });
  const socketRateByItem = new Map<string, number>();
  for (const peer of swarm.peers) {
    if (!peer.active || !peer.itemId) continue;
    socketRateByItem.set(peer.itemId, (socketRateByItem.get(peer.itemId) || 0) + Math.max(0, peer.receiveRateBps || 0));
  }
  const enrichedItems = items.map((item) => {
    const parsedRate = parseRateBytesPerSecond(item.progress.rate);
    // A recent socket sample must not make a governor-queued or held transfer look active.
    const effectiveRate = item.status === "pending" ? 0 : Math.max(parsedRate, socketRateByItem.get(item.id) || 0);
    if (item.status === "active" || item.status === "organizing") activeRateBytesPerSecond += effectiveRate;
    return {
      ...item,
      progress: {
        ...item.progress,
        rate: effectiveRate > parsedRate ? formatRateBytesPerSecond(effectiveRate) : item.progress.rate,
        rateBytesPerSecond: effectiveRate,
      },
    };
  });
  const activeItems = enrichedItems.filter((item) => item.status === "active" || item.status === "organizing");
  const activeRemainingBytes = Math.max(0, activeTotalBytes - activeBytes);
  const doneBytes = completedBytes + activeBytes + retainedBytes;
  const rawLog = includeBatchLogTail ? readTail(join(root, "batch.log"), 80_000).replace(/\x1b\[[0-9;]*[mK]/g, "") : "";
  return {
    generatedAt: new Date().toISOString(),
    root,
    state,
    totals: {
      totalBytes,
      doneBytes,
      percent: totalBytes ? Math.floor((doneBytes / totalBytes) * 1000) / 10 : 0,
      completedItems: items.filter((item) => item.status === "completed").length,
      totalItems: items.length,
      activeItems: activeItems.length,
      activeBytes,
      activeTotalBytes,
      activePercent: activeTotalBytes ? Math.floor((activeBytes / activeTotalBytes) * 1000) / 10 : 0,
      activeRateBytesPerSecond,
      activeEta: activeRateBytesPerSecond > 0 ? formatEtaSeconds(activeRemainingBytes / activeRateBytesPerSecond) : "",
      activeConnections,
      activeSeeders,
    },
    disk: options.includeSystemTelemetry === false
      ? diskUsageCache?.value || {filesystem:'',size:'',used:'',available:'',usePercent:'',mount:''}
      : await diskUsage(),
    swarm,
    items: enrichedItems,
    logs: includeLogs ? await listLogs() : [],
    batchLogTail: rawLog.split(/\r?\n/).slice(-80).join("\n"),
  };
}

function streamFingerprint(status: Awaited<ReturnType<typeof buildStatus>>) {
  return JSON.stringify({
    totals: status.totals,
    disk: status.disk,
    items: status.items,
    swarmUpdatedAt: status.swarm?.updatedAt,
  });
}

let streamStatusCache: { createdAt: number; value: Awaited<ReturnType<typeof buildStatus>> } | null = null;
let streamStatusPromise: Promise<Awaited<ReturnType<typeof buildStatus>>> | null = null;

export async function buildStreamStatus() {
  if (streamStatusCache && Date.now() - streamStatusCache.createdAt < 750) return streamStatusCache.value;
  if (!streamStatusPromise) {
    streamStatusPromise = buildStatus({ includeBatchLogTail: false, includeLogs: false })
      .then((value) => {
        streamStatusCache = { createdAt: Date.now(), value };
        return value;
      })
      .finally(() => {
        streamStatusPromise = null;
      });
  }
  return await streamStatusPromise;
}

function formString(form: FormData, key: string, fallback = "") {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : fallback;
}

function selectedFileIndexes(form: FormData, files: Array<{ index: number; length: number }>) {
  const raw = formString(form, "selectedFiles");
  if (!raw) return { indexes: [] as number[], totalBytes: files.reduce((sum, file) => sum + file.length, 0) };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Selected torrent files are invalid");
  }
  if (!Array.isArray(parsed)) throw new Error("Selected torrent files are invalid");
  const indexes = [...new Set(parsed.map(Number))].sort((left, right) => left - right);
  if (!indexes.length) throw new Error("Select at least one torrent file");
  const available = new Map(files.map((file) => [file.index, file.length]));
  if (indexes.some((index) => !Number.isInteger(index) || !available.has(index))) {
    throw new Error("Selected torrent files do not match this torrent");
  }
  return {
    indexes,
    totalBytes: indexes.reduce((sum, index) => sum + (available.get(index) ?? 0), 0),
  };
}

const riskyTorrentFilePattern = /\.(?:exe|dll|com|scr|bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|hta|msi|msp|reg|lnk|desktop|appimage|apk|jar|dmg|pkg|deb|rpm|sh|bash|zsh|fish|py|pl|rb)$/i;

function organizationRoutes(form: FormData, files: Array<{ index: number; path: string }>, selectedIndexes: number[]) {
  const raw = formString(form, "organizationRoutes");
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Organization routes are invalid");
  }
  if (!Array.isArray(parsed) || parsed.length > 100) throw new Error("Organization routes are invalid");
  if (!parsed.length) return [];
  const selected = new Set(selectedIndexes.length ? selectedIndexes : files.map((file) => file.index));
  const allowedRoots = [moviesDir, tvDir].map((path) => path.replace(/\/$/, ""));
  const routes = parsed.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("Organization routes are invalid");
    const record = entry as Record<string, unknown>;
    const sourcePath = String(record.sourcePath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    const destinationPath = String(record.destinationPath || "").trim().replace(/\/$/, "");
    if (!sourcePath || sourcePath.startsWith("/") || sourcePath.split("/").some((part) => !part || part === "..")) {
      throw new Error(`Unsafe organization source: ${sourcePath || "(empty)"}`);
    }
    if (!allowedRoots.some((root) => destinationPath === root || destinationPath.startsWith(`${root}/`))) {
      throw new Error(`Organization destination must be under ${moviesDir} or ${tvDir}`);
    }
    return { sourcePath, destinationPath };
  });
  const unmatched = files.filter((file) => {
    if (!selected.has(file.index)) return false;
    return routes.filter((route) => file.path === route.sourcePath || file.path.startsWith(`${route.sourcePath}/`)).length !== 1;
  });
  if (unmatched.length) throw new Error(`Organization routes must assign exactly one destination to ${unmatched.length} selected file(s)`);
  return routes;
}

function formBool(form: FormData, key: string, fallback = false) {
  const value = form.get(key);
  if (typeof value !== "string") return fallback;
  return value === "1" || value === "true" || value === "on";
}

async function torrentFromForm(form: FormData) {
  const upload = form.get("torrent");
  if (!(upload instanceof File) || !upload.name) throw new Error("Missing torrent file");
  if (!upload.name.toLowerCase().endsWith(".torrent")) throw new Error("Upload must be a .torrent file");
  const bytes = new Uint8Array(await upload.arrayBuffer());
  if (bytes.length > maxTorrentBytes) throw new Error("Torrent file is too large");
  if (!bytes.length) throw new Error("Torrent file is empty");
  return { bytes, filename: safeTorrentFilename(upload.name) };
}

async function intakeSourceFromForm(form: FormData) {
  const sourceUrl = formString(form, "sourceUrl") || formString(form, "magnetUri") || formString(form, "torrentUrl");
  if (sourceUrl) {
    if (sourceUrl.toLowerCase().startsWith("magnet:")) return { kind: "magnet" as const, magnetUri: sourceUrl };
    return await resolveSourceUrl(sourceUrl);
  }
  return { kind: "upload" as const, ...(await torrentFromForm(form)) };
}

async function metadataForSource(
  source: Awaited<ReturnType<typeof intakeSourceFromForm>>,
  options: { metadataTimeoutSeconds?: number; signal?: AbortSignal } = {},
) {
  if (source.kind === "magnet") {
    const magnet = magnetMetadata(source.magnetUri);
    const resolved = await resolveMagnetTorrent(source.magnetUri, magnet.hash, options.metadataTimeoutSeconds, options.signal);
    return {
      metadata: { ...torrentMetadata(resolved.bytes, resolved.filename), magnetUri: source.magnetUri, hash: magnet.hash },
      filename: "",
      magnetUri: source.magnetUri,
    };
  }
  return { metadata: torrentMetadata(source.bytes, source.filename), filename: source.filename, magnetUri: "" };
}

export async function preflightTorrentSource(
  sourceUrl: string,
  options: { metadataTimeoutSeconds?: number; signal?: AbortSignal } = {},
) {
  const source = sourceUrl.toLowerCase().startsWith("magnet:")
    ? { kind: "magnet" as const, magnetUri: sourceUrl }
    : await resolveSourceUrl(sourceUrl, options.signal);
  const { metadata } = await metadataForSource(source, options);
  return {
    payloadName: metadata.payloadName,
    totalBytes: metadata.totalBytes,
    fileCount: metadata.fileCount,
    sampleFiles: metadata.files
      .filter((file) => /\.(?:mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|webm)$/i.test(file.path))
      .slice(0, 40)
      .map((file) => file.path),
    seasonNumbers: seasonNumbersFromManifest(metadata.payloadName, metadata.files.map((file) => file.path)),
  };
}

export async function inspectTorrentUpload(req: Request) {
  const form = await req.formData();
  const source = await intakeSourceFromForm(form);
  const { metadata } = await metadataForSource(source);
  return Response.json(
    {
      ...metadata,
      source: {
        kind: source.kind,
        sourceUrl: "sourceUrl" in source ? source.sourceUrl : "",
        resolvedUrl: "resolvedUrl" in source ? source.resolvedUrl : "",
      },
      smartSetup: smartIntakeConfig(),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export function planTorrentUpload(req: Request) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (value: Record<string, unknown>) => controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      void (async () => {
        try {
          send({ type: "progress", message: "Reading torrent metadata and user instructions" });
          const form = await req.formData();
          const source = await intakeSourceFromForm(form);
          const { metadata, filename } = await metadataForSource(source);
          send({ type: "progress", message: `Prepared ${metadata.files.length} file records for planning` });
          const result = await createSmartIntakePlan({
            filename,
            payloadName: metadata.payloadName,
            files: metadata.files,
            suggested: metadata.suggested,
            additionalInstructions: formString(form, "additionalInstructions"),
            moviesDir,
            tvDir,
          }, (message) => send({ type: "progress", message }));
          send({ type: "result", ...result });
        } catch (error) {
          send({ type: "error", error: error instanceof Error ? error.message : String(error) });
        } finally {
          controller.close();
        }
      })();
    },
  });
  return new Response(stream, {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/x-ndjson; charset=utf-8",
      "x-accel-buffering": "no",
    },
  });
}

type PreparedTorrentItem = {
  item: Item;
  torrentWrite?: { filename: string; bytes: Uint8Array };
};

async function prepareTorrentItem(form: FormData, manifestItems: Item[]): Promise<PreparedTorrentItem> {
  const source = await intakeSourceFromForm(form);
  const { metadata, filename, magnetUri } = await metadataForSource(source);
  const selection = selectedFileIndexes(form, metadata.files);
  const selectedSet = new Set(selection.indexes.length ? selection.indexes : metadata.files.map((file) => file.index));
  const selectedPaths = metadata.files.filter((file) => selectedSet.has(file.index)).map((file) => file.path);
  const riskyFiles = metadata.files.filter((file) => selectedSet.has(file.index) && riskyTorrentFilePattern.test(file.path));
  if (riskyFiles.length) {
    throw new Error(`Selected content contains ${riskyFiles.length} executable or script file(s). Torplex will not queue risky payloads.`);
  }
  const id = slugify(formString(form, "id", metadata.suggested.id));
  const title = formString(form, "title", metadata.suggested.title);
  const mediaType: "movie" | "show" =
    formString(form, "mediaType", metadata.suggested.mediaType) === "movie" ? "movie" : "show";
  let destinationPath = formString(form, "destinationPath", metadata.suggested.destinationPath);
  const strategyInput = formString(form, "organizeStrategy", metadata.suggested.organizeStrategy);
  const targetSubdir = formString(form, "targetSubdir", metadata.suggested.targetSubdir);
  const routes = organizationRoutes(form, metadata.files, selection.indexes);
  if (strategyInput === "routeDirectories" && !routes.length) throw new Error("Add at least one folder route");
  if (!id || !title || !destinationPath) throw new Error("Missing required manifest fields");
  if (mediaType === "movie" && destinationPath.replace(/\/$/, "") === moviesDir.replace(/\/$/, "")) {
    destinationPath = join(moviesDir, title);
  }
  const allowedRoots = [moviesDir, tvDir].map((path) => path.replace(/\/$/, ""));
  if (!allowedRoots.some((root) => destinationPath === root || destinationPath.startsWith(`${root}/`))) {
    throw new Error(`Destination must be under ${moviesDir} or ${tvDir}`);
  }
  if (manifestItems.some((item) => item.id === id)) throw new Error(`Manifest already has item id ${id}`);
  if (filename && manifestItems.some((item) => item.torrentFile === filename)) throw new Error(`Manifest already uses ${filename}`);
  if (magnetUri && manifestItems.some((item) => item.magnetUri === magnetUri)) throw new Error("Manifest already has this magnet link");

  const organize =
    strategyInput === "routeDirectories"
      ? { strategy: "routeDirectories" as const, routes }
      : strategyInput === "moveRoot"
      ? { strategy: "moveRoot" as const }
      : { strategy: "mergeRoot" as const, ...(targetSubdir ? { targetSubdir } : {}) };

  const item: Item = {
    id,
    ...(filename ? { torrentFile: filename } : {}),
    ...(magnetUri ? { magnetUri } : {}),
    ...("sourceUrl" in source && source.sourceUrl ? { sourceUrl: source.sourceUrl } : {}),
    title,
    destination: { type: mediaType, path: destinationPath },
    organize,
    payloadName: metadata.payloadName,
    totalBytes: selection.totalBytes,
    fileCount: selection.indexes.length || metadata.fileCount,
    ...(selection.indexes.length && selection.indexes.length < metadata.fileCount ? { selectFiles: selection.indexes } : {}),
    selectedPaths,
    rightsAttestedAt: new Date().toISOString(),
    ...(formBool(form, "removeSuperseded") ? { replacement: { removeSuperseded: true } } : {}),
    postDownload: {
      verifyStreams: formBool(form, "verifyStreams"),
      scanForMalware: true,
      ensureEnglishSubtitles: formBool(form, "ensureEnglishSubtitles"),
      verifyCanonicalMetadata: formBool(form, "verifyCanonicalMetadata"),
      verifyArtwork: formBool(form, "verifyArtwork"),
      validateMetadataWithAi: formBool(form, "validateMetadataWithAi"),
      refreshPlex: formBool(form, "refreshPlex"),
    },
  };

  return {
    item,
    ...(source.kind !== "magnet" ? { torrentWrite: { filename, bytes: source.bytes } } : {}),
  };
}

function assertUniquePreparedItems(prepared: PreparedTorrentItem[]) {
  const ids = new Set<string>();
  const filenames = new Set<string>();
  const magnets = new Set<string>();
  for (const { item, torrentWrite } of prepared) {
    if (ids.has(item.id)) throw new Error(`Batch contains duplicate queue id ${item.id}`);
    ids.add(item.id);
    if (torrentWrite) {
      if (filenames.has(torrentWrite.filename)) throw new Error(`Batch contains duplicate torrent file ${torrentWrite.filename}`);
      filenames.add(torrentWrite.filename);
    }
    if (item.magnetUri) {
      if (magnets.has(item.magnetUri)) throw new Error("Batch contains the same magnet link more than once");
      magnets.add(item.magnetUri);
    }
  }
}

async function persistPreparedItems(manifest: Manifest, prepared: PreparedTorrentItem[]) {
  const torrentDir = join(root, "torrents");
  const writes = prepared.flatMap(({ torrentWrite }) => torrentWrite ? [torrentWrite] : []);
  if (writes.length) await mkdir(torrentDir, { recursive: true });
  for (const write of writes) {
    const destination = join(torrentDir, write.filename);
    if (existsSync(destination) && !Buffer.from(readFileSync(destination)).equals(Buffer.from(write.bytes))) throw new Error(`Torrent descriptor already exists with different contents: ${write.filename}`);
  }
  const written: string[] = [];
  try {
    for (const write of writes) {
      const destination = join(torrentDir, write.filename);
      if (existsSync(destination)) continue; // Byte-identical orphan from a crash before manifest publication.
      const temporary=join(torrentDir,`.${write.filename}.${randomUUID()}.tmp`);
      try { await writeFile(temporary,write.bytes,{flag:'wx',mode:0o600});await link(temporary,destination); }
      finally { await rm(temporary,{force:true}); }
      written.push(destination);
    }
    manifest.items.push(...prepared.map(({ item }) => item));
    await saveManifest(manifest);
  } catch (error) {
    await Promise.all(written.map((path) => rm(path, { force: true })));
    throw error;
  }
}

export async function addTorrentUpload(req: Request) {
  return withManifestLock(root, async () => {
    const form = await req.formData();
    if (!formBool(form, "rightsConfirmed")) {
      throw new Error("Confirm that you have the rights to download this content");
    }
    const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: new Date().toISOString(), items: [] });
    const prepared = await prepareTorrentItem(form, manifest.items);
    await persistPreparedItems(manifest, [prepared]);
    return Response.json({ ok: true, item: prepared.item, restartMessage: "Queued; runner will pick it up automatically" }, { headers: { "cache-control": "no-store" } });
  });
}

type BulkIntakeEntry = {
  clientId: string;
  sourceUrl?: string;
  fields?: Record<string, unknown>;
};

function bulkEntryForm(entry: BulkIntakeEntry, upload: FormDataEntryValue | null) {
  const form = new FormData();
  if (entry.sourceUrl) form.set("sourceUrl", entry.sourceUrl);
  if (upload instanceof File && upload.name) form.set("torrent", upload);
  for (const [key, value] of Object.entries(entry.fields || {})) {
    if (typeof value === "boolean") {
      if (value) form.set(key, "on");
    } else if (typeof value === "string" || typeof value === "number") {
      form.set(key, String(value));
    } else if (Array.isArray(value) || (value && typeof value === "object")) {
      form.set(key, JSON.stringify(value));
    }
  }
  return form;
}

export async function addTorrentBatch(req: Request) {
  return withManifestLock(root, async () => {
    const form = await req.formData();
    if (!formBool(form, "rightsConfirmed")) {
      throw new Error("Confirm that you have the rights to download every item in this batch");
    }
    const rawItems = formString(form, "items");
    let entries: BulkIntakeEntry[];
    try {
      entries = JSON.parse(rawItems) as BulkIntakeEntry[];
    } catch {
      throw new Error("Bulk intake data is invalid");
    }
    if (!Array.isArray(entries) || !entries.length || entries.length > 40) {
      throw new Error("A batch must contain between 1 and 40 items");
    }
    if (entries.some((entry) => !entry || typeof entry.clientId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(entry.clientId))) {
      throw new Error("Bulk intake item identifiers are invalid");
    }
    const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: new Date().toISOString(), items: [] });
    const prepared = await Promise.all(entries.map((entry) => {
      const upload = form.get(`torrent:${entry.clientId}`);
      if (!entry.sourceUrl && !(upload instanceof File && upload.name)) throw new Error("Every batch item needs a source");
      return prepareTorrentItem(bulkEntryForm(entry, upload), manifest.items);
    }));
    assertUniquePreparedItems(prepared);
    await persistPreparedItems(manifest, prepared);
    return Response.json({
      ok: true,
      items: prepared.map(({ item }) => item),
      restartMessage: `Queued ${prepared.length} item${prepared.length === 1 ? "" : "s"}; runner will pick them up automatically`,
    }, { headers: { "cache-control": "no-store" } });
  });
}

type StatusSubscriber = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  lastFingerprint: string;
  lastSwarmUpdatedAt: string;
  lastHeartbeatAt: number;
};

const statusStreamEncoder = new TextEncoder();
const statusSubscribers = new Set<StatusSubscriber>();
let statusStreamTimer: ReturnType<typeof setTimeout> | undefined;
let statusStreamRunning = false;

function encodeStatusEvent(event: string, data: unknown) {
  return statusStreamEncoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function removeStatusSubscriber(subscriber: StatusSubscriber) {
  statusSubscribers.delete(subscriber);
  if (!statusSubscribers.size && statusStreamTimer) {
    clearTimeout(statusStreamTimer);
    statusStreamTimer = undefined;
  }
}

function enqueueStatus(subscriber: StatusSubscriber, chunk: Uint8Array) {
  try {
    subscriber.controller.enqueue(chunk);
    return true;
  } catch {
    removeStatusSubscriber(subscriber);
    return false;
  }
}

function scheduleStatusStream(delay: number) {
  if (statusStreamTimer) clearTimeout(statusStreamTimer);
  statusStreamTimer = statusSubscribers.size
    ? setTimeout(() => void pumpStatusStream(), delay)
    : undefined;
}

async function pumpStatusStream() {
  if (statusStreamRunning || !statusSubscribers.size) return;
  statusStreamRunning = true;
  let nextDelay = idleStreamIntervalMs;
  try {
    const status = await buildStreamStatus();
    const active = (status.totals.activeItems ?? 0) > 0;
    const fingerprint = streamFingerprint(status);
    const now = Date.now();
    nextDelay = active ? activeStreamIntervalMs : idleStreamIntervalMs;
    for (const subscriber of [...statusSubscribers]) {
      if (fingerprint !== subscriber.lastFingerprint) {
        subscriber.lastFingerprint = fingerprint;
        const includeSwarm = status.swarm.updatedAt !== subscriber.lastSwarmUpdatedAt;
        if (includeSwarm) subscriber.lastSwarmUpdatedAt = status.swarm.updatedAt;
        enqueueStatus(subscriber, encodeStatusEvent("status", includeSwarm ? status : { ...status, swarm: undefined }));
      } else if (now - subscriber.lastHeartbeatAt >= streamHeartbeatMs) {
        subscriber.lastHeartbeatAt = now;
        enqueueStatus(subscriber, statusStreamEncoder.encode(`: idle ${new Date(now).toISOString()}\n\n`));
      }
    }
  } catch (error) {
    const event = encodeStatusEvent("error", { message: error instanceof Error ? error.message : String(error) });
    for (const subscriber of [...statusSubscribers]) enqueueStatus(subscriber, event);
  } finally {
    statusStreamRunning = false;
    scheduleStatusStream(nextDelay);
  }
}

export function statusStream() {
  let subscriber: StatusSubscriber | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      subscriber = { controller, lastFingerprint: "", lastSwarmUpdatedAt: "", lastHeartbeatAt: 0 };
      statusSubscribers.add(subscriber);
      enqueueStatus(subscriber, statusStreamEncoder.encode("retry: 1000\n\n"));
      if (statusSubscribers.size === 1) void pumpStatusStream();
    },
    cancel() {
      if (subscriber) removeStatusSubscriber(subscriber);
    },
  });
}

export async function inspectIngestSource(sourceUrl: string, signal?: AbortSignal) {
  const source = sourceUrl.toLowerCase().startsWith("magnet:")
    ? { kind: "magnet" as const, magnetUri: sourceUrl }
    : await resolveSourceUrl(sourceUrl, signal);
  return (await metadataForSource(source, { signal })).metadata;
}

/** Materialize exactly the descriptor used for a bounded probe. Never expose tracker URLs in tool results. */
export async function prepareIngestProbeSource(sourceUrl: string, signal?: AbortSignal) {
  const source = sourceUrl.toLowerCase().startsWith('magnet:')
    ? { kind: 'magnet' as const, magnetUri: sourceUrl }
    : await resolveSourceUrl(sourceUrl, signal);
  const { metadata } = await metadataForSource(source, { signal });
  const bytes = source.kind === 'magnet'
    ? readFileSync(join(root, 'torrent-metadata', magnetMetadata(source.magnetUri).hash.toLowerCase(), 'metadata.torrent'))
    : source.bytes;
  const fingerprint = createHash('sha256').update(bytes).digest('hex');
  const directory = join(root, 'source-probes', fingerprint);
  await mkdir(directory, { recursive: true });
  const torrentPath = join(directory, 'source.torrent');
  await writeFile(torrentPath, bytes, { mode: 0o600 });
  return { metadata, fingerprint, torrentPath };
}

export async function enqueueIngestSource(input: {
  id: string; requestId: string; workId: string; catalogKey: string; title: string; mediaType: "movie" | "show";
  sourceUrl: string; destinationPath: string; unitKeys: string[]; approvedAt: string;
  selectedFiles: number[]; routes: IngestFileRoute[];
  expectedTorrentFingerprint?: string;
}, signal?: AbortSignal) {
  if (!input.approvedAt || !input.unitKeys.length || !input.routes.length) throw new Error("An approved catalog scope is required");
  if (!/^[a-z0-9-]{1,100}$/i.test(input.id)) throw new Error("Invalid queue identifier");
  const allowedRoot = input.mediaType === "movie" ? moviesDir : tvDir;
  if (!input.destinationPath.startsWith(`${allowedRoot}/`) || input.destinationPath.slice(allowedRoot.length + 1).includes("/")) throw new Error("Invalid catalog destination");
  safeIngestPath(input.destinationPath.slice(allowedRoot.length + 1));
  const source = input.sourceUrl.toLowerCase().startsWith("magnet:")
    ? { kind: "magnet" as const, magnetUri: input.sourceUrl }
    : await resolveSourceUrl(input.sourceUrl, signal);
  const { metadata } = await metadataForSource(source, { signal });
  const descriptor = source.kind === 'magnet'
    ? readFileSync(join(root, 'torrent-metadata', magnetMetadata(source.magnetUri).hash.toLowerCase(), 'metadata.torrent'))
    : source.bytes;
  const fingerprint = createHash('sha256').update(descriptor).digest('hex');
  if (input.expectedTorrentFingerprint && fingerprint !== input.expectedTorrentFingerprint) throw new Error('The source descriptor changed after probing; inspect it again before queueing');
  safeIngestPath(metadata.payloadName);
  if (metadata.payloadName.includes("/")) throw new Error("Invalid torrent payload root");
  const selected = metadata.files.filter((file) => input.selectedFiles.includes(file.index));
  if (selected.length !== input.selectedFiles.length || selected.some((file) => riskyTorrentFilePattern.test(file.path))) throw new Error("Invalid or unsafe catalog file selection");
  for (const route of input.routes) {
    safeIngestPath(route.sourcePath);
    safeIngestPath(route.relativeDestination);
    if (!selected.some((file) => file.path === route.sourcePath && file.length === route.length)) throw new Error("Catalog route does not match torrent metadata");
  }
  if (new Set(input.routes.map((route) => route.relativeDestination)).size !== input.routes.length) throw new Error("Catalog routes collide");
  if (signal?.aborted) throw signal.reason;
  // Do not hold the global manifest lock while waiting for an in-flight bounded probe to flush.
  // Its queue item is still unpublished, and adoption never overwrites existing staging.
  await adoptProbePayload(root, fingerprint, input.id);
  return withManifestLock(root, async () => {
    if (signal?.aborted) throw signal.reason;
    const manifest = readJson<Manifest>(join(root, "manifest.json"), { createdAt: new Date().toISOString(), items: [] });
    const existing = manifest.items.find((item) => item.id === input.id);
    if (existing) {
      if (existing.sourceUrl !== input.sourceUrl || existing.ingest?.catalogKey !== input.catalogKey
        || JSON.stringify(existing.ingest?.unitKeys) !== JSON.stringify(input.unitKeys)) throw new Error('Queue identifier is already used by a different source or catalog scope');
      await releaseRemovalForApprovedEnqueue(input.id);
      return existing;
    }
    const filename = `${input.id}.torrent`;
    const item: Item = {
      id: input.id, title: input.title, sourceUrl: input.sourceUrl,
      ...(source.kind === "magnet" ? { magnetUri: source.magnetUri } : { torrentFile: filename }),
      payloadName: metadata.payloadName, totalBytes: selected.reduce((sum, file) => sum + file.length, 0), fileCount: selected.length,
      selectFiles: input.selectedFiles, selectedPaths: selected.map((file) => file.path), rightsAttestedAt: input.approvedAt,
      ingest: { requestId: input.requestId, workId: input.workId, catalogKey: input.catalogKey, unitKeys: input.unitKeys },
      destination: { type: input.mediaType, path: input.destinationPath },
      organize: { strategy: "routeFiles", files: input.routes },
      postDownload: { verifyStreams: true, scanForMalware: true, ensureEnglishSubtitles: true,
        verifyCanonicalMetadata: true, verifyArtwork: true, validateMetadataWithAi: false, refreshPlex: true },
    };
    await persistPreparedItems(manifest, [{ item, ...(source.kind === "magnet" ? {} : { torrentWrite: { filename, bytes: source.bytes } }) }]);
    await releaseRemovalForApprovedEnqueue(input.id);
    return item;
  });
}
