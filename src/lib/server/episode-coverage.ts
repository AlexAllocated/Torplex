export type EpisodeNumber = { season: number; episode: number };

export function episodeNumbersFromName(value: string): EpisodeNumber[] {
  const output = new Map<string, EpisodeNumber>();
  const add = (season: number, episode: number) => {
    if (season > 0 && episode > 0 && episode <= 999) output.set(`${season}:${episode}`, { season, episode });
  };
  for (const match of value.matchAll(/\bS(\d{1,2})[ ._-]*E(\d{1,3})((?:E\d{1,3})*|)(?:[ ._]*-[ ._]*(?:S\d{1,2})?E?(\d{1,3}))?(?=\b|[ ._-])/gi)) {
    const season = Number(match[1]);
    const first = Number(match[2]);
    const last = match[4] ? Number(match[4]) : first;
    if (last < first || last - first > 50) continue;
    for (let episode = first; episode <= last; episode++) add(season, episode);
    for (const extra of match[3].matchAll(/E(\d{1,3})/gi)) add(season, Number(extra[1]));
  }
  for (const match of value.matchAll(/\b(\d{1,2})x(\d{2,3})\b/gi)) add(Number(match[1]), Number(match[2]));
  for (const match of value.matchAll(/\bSeason[ ._-]*(\d{1,2})[ ._-]*Episode[ ._-]*(\d{1,3})\b/gi)) add(Number(match[1]), Number(match[2]));
  return [...output.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
}

export function manifestEpisodeNumbers(metadata: { payloadName: string; sampleFiles: string[] }) {
  const videos = metadata.sampleFiles.filter((file) => /\.(?:mkv|mp4|avi|m4v|ts|m2ts|mov|wmv|webm)$/i.test(file)
    && !/(?:^|[\/ ._-])sample(?:[\/ ._-]|$)/i.test(file));
  if (!videos.length) return [];
  const parsed = videos.map((file) => episodeNumbersFromName(file));
  if (videos.length === 1 && !parsed[0].length) return episodeNumbersFromName(metadata.payloadName);
  if (parsed.some((episodes) => !episodes.length)) return [];
  return [...new Map(parsed.flat().map((entry) => [`${entry.season}:${entry.episode}`, entry])).values()];
}

export function missingEpisodes(required: number[], available: number[]) {
  const found = new Set(available);
  return required.filter((episode) => !found.has(episode));
}

export function episodeTitleMatches(name: string, title: string, year: number | null) {
  const normalize = (text: string) => text.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  const normalized = normalize(name);
  const canonical = normalize(title);
  const position = ` ${normalized} `.indexOf(` ${canonical} `);
  if (position < 0) return false;
  const suffix = normalized.slice(position + canonical.length).trim();
  const releaseYear = suffix.match(/^(\d{4})\b/)?.[1];
  return !releaseYear || year === null || Number(releaseYear) === year;
}
