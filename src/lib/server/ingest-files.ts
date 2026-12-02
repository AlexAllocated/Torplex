import { extname, join } from "node:path";
import { episodeNumbersFromName, episodeTitleMatches } from "./episode-coverage";
import type { IngestWork } from "./ingest-model";

export type IngestFile = { index: number; path: string; length: number };
export type IngestFileRoute = { sourcePath: string; relativeDestination: string; length: number };
const video = /\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i;
const extra = /(?:^|[\/ ._-])(?:sample|trailer|featurette|extras?|proof)(?:[\/ ._-]|$)/i;
export function safeMediaName(value: string) {
  const clean = value.replace(/[\\/\x00-\x1f<>:"|?*]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+|\.+$/g, "");
  if (!clean) throw new Error("The catalog title cannot form a media folder name");
  return clean.slice(0, 180);
}
export function mediaFolder(work: Pick<IngestWork, "title" | "year">) {
  return `${safeMediaName(work.title)}${work.year ? ` (${work.year})` : ""}`;
}
export function safeIngestPath(path: string) {
  if (!path || path.includes("\\") || path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Unsafe media file path");
  return path;
}

export function planIngestFiles(work: IngestWork, metadata: { payloadName: string; files: IngestFile[] }, options: { titleAccepted?: boolean; mappings?: Array<{ fileIndex: number; unitKeys: string[] }> } = {}) {
  const missing = work.units.filter((unit) => unit.status === "missing");
  const wanted = new Map(missing.map((unit) => [unit.key, unit]));
  const routes: IngestFileRoute[] = [];
  const selectedFiles: number[] = [];
  const covered = new Set<string>();
  const videos = metadata.files.filter((file) => video.test(file.path) && !extra.test(file.path) && file.length > 0);
  const rootMatches = episodeTitleMatches(metadata.payloadName, work.title, work.year);
  if (!rootMatches && !options.titleAccepted) throw new Error("The torrent manifest does not identify the requested title");
  for (const file of videos.sort((a, b) => b.length - a.length)) {
    safeIngestPath(file.path);
    let keys: string[];
    const mapping = options.mappings?.find(entry => entry.fileIndex === file.index);
    if (options.mappings?.length) {
      if (!mapping) continue;
      keys = mapping.unitKeys;
      if (!keys.length || new Set(keys).size !== keys.length || keys.some(key => !wanted.has(key))) throw new Error('File mapping includes media outside the requested gaps');
      if (work.type === 'movie' && (keys.length !== 1 || keys[0] !== 'movie')) throw new Error('Invalid movie mapping');
      const mapped = keys.map(key => wanted.get(key)!);
      if (work.type === 'show' && mapped.some((unit,index) => unit.season !== mapped[0].season || (index > 0 && unit.episode !== mapped[index-1].episode! + 1))) throw new Error('One file must map to consecutive episodes in one season');
      if (keys.some(key => covered.has(key))) throw new Error('Duplicate episode coverage in file mappings');
    } else if (work.type === "movie") {
      if (!wanted.has("movie") || covered.has("movie")) continue;
      if (videos.length > 1 && !episodeTitleMatches(file.path, work.title, work.year)) continue;
      keys = ["movie"];
    } else {
      let episodes = episodeNumbersFromName(file.path);
      if (!episodes.length && videos.length === 1) episodes = episodeNumbersFromName(metadata.payloadName);
      keys = episodes.map(({ season, episode }) => `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`);
      // A multi-episode file is usable only when every episode belongs to this approved gap.
      if (!keys.length || keys.some((key) => !wanted.has(key)) || keys.every((key) => covered.has(key))) continue;
    }
    const units = keys.map((key) => wanted.get(key)!);
    const first = units[0];
    const episodeCode = keys.length === 1 ? keys[0] : `${keys[0]}-E${String(units.at(-1)!.episode).padStart(2, "0")}`;
    const filename = work.type === "movie" ? mediaFolder(work)
      : `${safeMediaName(work.title)} - ${episodeCode} - ${safeMediaName(units.map((unit) => unit.title).join(" + "))}`;
    const relativeDestination = work.type === "movie" ? `${filename}${extname(file.path).toLowerCase()}`
      : join(`Season ${String(first.season).padStart(2, "0")}`, `${filename}${extname(file.path).toLowerCase()}`);
    routes.push({ sourcePath: file.path, relativeDestination, length: file.length });
    selectedFiles.push(file.index);
    keys.forEach((key) => covered.add(key));
    const stem = file.path.slice(0, -extname(file.path).length);
    for (const subtitle of metadata.files.filter((entry) => entry.path.startsWith(`${stem}.`) && /\.(?:srt|ass|ssa|vtt)$/i.test(entry.path)
      && !extra.test(entry.path))) {
      const suffix = subtitle.path.slice(stem.length);
      safeIngestPath(subtitle.path);
      routes.push({ sourcePath: subtitle.path, relativeDestination: relativeDestination.slice(0, -extname(relativeDestination).length) + suffix, length: subtitle.length });
      selectedFiles.push(subtitle.index);
    }
  }
  if (options.mappings?.some(mapping => !videos.some(file => file.index === mapping.fileIndex))) throw new Error('Mapped file is not a real video in the torrent');
  if (!covered.size) throw new Error("This manifest does not fill any remaining catalog gaps");
  return { routes, selectedFiles, unitKeys: [...covered], totalBytes: routes.reduce((sum, route) => sum + route.length, 0) };
}
