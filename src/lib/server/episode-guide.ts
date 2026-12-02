export type GuideEpisode = { season: number; number: number | null; name: string; airdate: string };
type GuideSeason = { number: number; episodeOrder: number | null; endDate: string | null };
type GuideShow = { id: number; name: string; premiered: string | null; url: string };
export type EpisodeGuide = { show: GuideShow; seasons: GuideSeason[]; episodes: GuideEpisode[] };

const cache = new Map<string, { expires: number; guide: EpisodeGuide }>();
const normalize = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

export function exactGuideShow(shows: GuideShow[], title: string, year: number | null) {
  const matches = shows.filter((show) => normalize(show.name) === normalize(title)
    && (year === null || Number(show.premiered?.slice(0, 4)) === year));
  if (matches.length !== 1) throw new Error("Could not uniquely identify the series in the episode guide");
  return matches[0];
}

async function request(path: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`https://api.tvmaze.com${path}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Episode guide returned HTTP ${response.status}`);
  return response.json();
}

export async function loadEpisodeGuide(title: string, year: number | null, signal?: AbortSignal): Promise<EpisodeGuide> {
  const key = `${normalize(title)}:${year}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.guide;
  const results = await request(`/search/shows?q=${encodeURIComponent(title)}`, signal) as Array<{ show: GuideShow }>;
  const show = exactGuideShow(results.map((result) => result.show), title, year);
  const [seasons, episodes] = await Promise.all([
    request(`/shows/${show.id}/seasons`, signal),
    request(`/shows/${show.id}/episodes`, signal),
  ]);
  const guide = { show, seasons, episodes } as EpisodeGuide;
  // Bounded, short-lived cache; ongoing seasons must be checked again later.
  if (cache.size >= 200) cache.delete(cache.keys().next().value!);
  cache.set(key, { expires: Date.now() + 3_600_000, guide });
  return guide;
}

export function completeSeasonEpisodes(guide: EpisodeGuide, seasonNumber: number, today = new Date().toISOString().slice(0, 10)) {
  const season = guide.seasons.find((entry) => entry.number === seasonNumber);
  if (!season?.endDate || season.endDate >= today) throw new Error("The episode guide does not confirm that this season has finished airing");
  const episodes = guide.episodes.filter((episode) => episode.season === seasonNumber && Number.isInteger(episode.number) && episode.number! > 0)
    .sort((left, right) => left.number! - right.number!);
  if (!episodes.length || episodes.some((episode, index) => episode.number !== index + 1 || !episode.airdate || episode.airdate >= today)
    // The order is an announced count and can lag actual aired episodes.
    // Require at least that many episodes, plus contiguous numbering through the finale.
    || (season.episodeOrder !== null && season.episodeOrder > episodes.length)
    || episodes.at(-1)?.airdate !== season.endDate) {
    throw new Error("The episode guide does not provide a consistent, complete regular-episode list for this season");
  }
  return episodes.map((episode) => ({ ...episode, number: episode.number! }));
}
