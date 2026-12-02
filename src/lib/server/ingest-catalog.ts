import { completeSeasonEpisodes, loadEpisodeGuide } from "./episode-guide";
import { unitKey, type IngestWork } from "./ingest-model";
import type { SearchWork } from "./torrent-search";

export async function buildIngestCatalog(works: SearchWork[], signal?: AbortSignal): Promise<IngestWork[]> {
  const today = new Date().toISOString().slice(0, 10);
  const result: IngestWork[] = [];
  for (const work of works) {
    if (signal?.aborted) throw signal.reason;
    if (work.type === "movie") {
      result.push({ ...work, catalogComplete: true, units: [{ key: "movie", title: work.title, status: "missing" }] });
      continue;
    }
    const guide = await loadEpisodeGuide(work.title, work.year, signal);
    const seasons = work.allSeasons
      ? guide.seasons.filter((season) => season.number > 0 && guide.episodes.some((episode) => episode.season === season.number && episode.airdate && episode.airdate <= today)).map((season) => season.number)
      : work.requiredSeasons;
    if (!seasons.length) throw new Error(`${work.title}: no requested regular seasons could be confirmed`);
    const units: IngestWork["units"] = [];
    const notes: string[] = [];
    for (const number of seasons) {
      const season = guide.seasons.find((entry) => entry.number === number);
      if (!season) throw new Error(`${work.title}: season ${number} is not in the episode guide`);
      let episodes = guide.episodes.filter((episode) => episode.season === number && Number.isInteger(episode.number) && episode.number! > 0);
      if (season.endDate && season.endDate < today) {
        try { episodes = completeSeasonEpisodes(guide, number, today); }
        catch (error) {
          notes.push(`Season ${number}: ${error instanceof Error ? error.message : String(error)}; downloading known episodes while the guide is rechecked`);
        }
      }
      else notes.push(`Season ${number} has not finished airing or its final episode count is unconfirmed`);
      for (const episode of episodes) units.push({
        key: unitKey(number, episode.number!), title: episode.name, season: number, episode: episode.number!, airdate: episode.airdate,
        status: !episode.airdate || episode.airdate >= today ? "unaired" : "missing",
      });
    }
    result.push({ ...work, requiredSeasons: seasons, units, guideUrl: guide.show.url,
      catalogComplete: !notes.length, catalogNote: notes.join(". ") });
  }
  return result;
}
