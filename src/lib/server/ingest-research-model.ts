import type { SearchCandidate } from './torrent-search';
export type SourceJudgment = { workId: string; accepted: boolean; scope: 'series' | 'season' | 'episode' | 'movie' | 'unknown'; seasons: number[]; episodes: Array<{season:number;episode:number}>; score: number; reason: string };
export type IngestResearch = { status: 'pending' | 'running' | 'complete' | 'failed'; authorizedUntil?: string; calls: number; candidates: SearchCandidate[]; judgments: Record<string, SourceJudgment>; summary?: string; finishedAt?: string };
export const researchSourceKey = (source: string) => source.match(/urn:btih:([a-z0-9]+)/i)?.[1]?.toLowerCase() || source;
export function researchKey(workId: string, source: string) { return `${workId}:${researchSourceKey(source)}`; }
export function applyResearch(candidates: SearchCandidate[], research?: IngestResearch) {
  return candidates.map(candidate => ({...candidate,aiMatch:research?.judgments[researchKey(candidate.workId,candidate.sourceUrl)]}));
}
