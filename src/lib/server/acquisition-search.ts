import { episodeNumbersFromName } from './episode-coverage';
import { seasonNumbersFromManifest } from './torrent-coverage';
import type { SearchCandidate } from './torrent-search';
import type { IngestWork } from './ingest-model';

// Several Nova providers match complete tokens: S11 does NOT match S11E01.
// Retain the requested query, but supplement it with the cached plain-title search.
export function supplementSourceResults(work: IngestWork, query:string, direct:SearchCandidate[], broad:SearchCandidate[]) {
  const episodes=episodeNumbersFromName(query);
  const seasons=seasonNumbersFromManifest(query,[]);
  const relevant=broad.filter(candidate=>{
    const foundEpisodes=episodeNumbersFromName(candidate.name);
    const foundSeasons=seasonNumbersFromManifest(candidate.name,[]);
    if(episodes.length)return episodes.some(e=>foundEpisodes.some(f=>e.season===f.season&&e.episode===f.episode))
      ||!foundEpisodes.length&&foundSeasons.some(s=>episodes.some(e=>e.season===s));
    if(seasons.length)return foundSeasons.some(s=>seasons.includes(s));
    return !foundSeasons.length||!work.requiredSeasons.length||foundSeasons.some(s=>work.requiredSeasons.includes(s));
  });
  const bySource=new Map<string,SearchCandidate>();
  for(const candidate of [...direct,...relevant]){
    const key=candidate.infoHash?.toLowerCase()||candidate.sourceUrl.match(/urn:btih:([a-z0-9]+)/i)?.[1]?.toLowerCase()||candidate.sourceUrl;
    const old=bySource.get(key);if(!old||candidate.seeders>old.seeders)bySource.set(key,candidate);
  }
  return [...bySource.values()];
}
export function hasEpisodeSearch(searches:Array<{workId:string;query:string}>,workId:string,season:number,episode:number) {
  return searches.some(search=>search.workId===workId&&episodeNumbersFromName(search.query).some(e=>e.season===season&&e.episode===episode));
}
