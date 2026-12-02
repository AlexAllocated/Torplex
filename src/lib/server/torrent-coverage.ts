const seasonRangePatterns = [
  /\bS(?:eason)?[ ._-]*0?(\d{1,2})\s*(?:-|to|through|thru)\s*S?(?:eason)?[ ._-]*0?(\d{1,2})\b/gi,
  /\bSeasons?[ ._-]*0?(\d{1,2})\s*(?:-|to|through|thru)\s*0?(\d{1,2})\b/gi,
];

const seasonPatterns = [
  /\bS0?(\d{1,2})(?=E\d{1,3}\b|\b|[ ._-])/gi,
  /\bSeasons?[ ._-]*0?(\d{1,2})\b/gi,
];

function addSeason(seasons: Set<number>, value: number) {
  if (Number.isInteger(value) && value >= 0 && value <= 99) seasons.add(value);
}

export function seasonNumbersFromManifest(payloadName: string, files: string[]) {
  const seasons = new Set<number>();
  const inputs = [payloadName, ...files].filter(Boolean);
  for (const input of inputs) {
    for (const pattern of seasonRangePatterns) {
      pattern.lastIndex = 0;
      for (const match of input.matchAll(pattern)) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || end - start > 30) continue;
        for (let season = start; season <= end; season += 1) addSeason(seasons, season);
      }
    }
    for (const pattern of seasonPatterns) {
      pattern.lastIndex = 0;
      for (const match of input.matchAll(pattern)) addSeason(seasons, Number(match[1]));
    }
  }
  return [...seasons].sort((left, right) => left - right);
}

export function coversSeasons(actual: number[], required: number[]) {
  if (!required.length) return true;
  const available = new Set(actual);
  return required.every((season) => available.has(season));
}

/** An episode's season number is not evidence of a complete-season pack. */
export function isEpisodeRelease(name: string) {
  return /\bS\d{1,2}[ ._-]*E\d{1,3}(?=\b|E\d)|\b\d{1,2}x\d{2,3}\b|\bSeason[ ._-]*\d{1,2}[ ._-]*Episode[ ._-]*\d{1,3}\b/i.test(name);
}

export function isEpisodeOnlyManifest(payloadName: string, sampleFiles: string[]) {
  if (isEpisodeRelease(payloadName)) return true;
  const videoFiles = sampleFiles.filter((file) => /\.(?:mkv|mp4|avi|m4v|ts|m2ts|mov|wmv|webm)$/i.test(file)
    && !/(?:^|[\/ ._-])sample(?:[\/ ._-]|$)/i.test(file));
  return videoFiles.length === 1 && isEpisodeRelease(videoFiles[0]);
}

export function packScopeMismatch(name: string, requiredSeasons: number[], singleSeason: boolean) {
  if (isEpisodeRelease(name)) return "episode";
  const seasons = seasonNumbersFromManifest(name, []).filter((season) => season > 0);
  if (seasons.length && (!coversSeasons(seasons, requiredSeasons)
    || (singleSeason && seasons.some((season) => !requiredSeasons.includes(season))))) return "season";
  return null;
}
