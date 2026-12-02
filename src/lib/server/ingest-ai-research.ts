import { collectIngestListings, reviewIngestListings, searchSourcesFingerprint, type SearchCandidate } from './torrent-search';
import { ingestQueryCache } from './ingest-query-cache';
import { updateIngestRequest } from './ingest-store';
import { researchKey, type IngestResearch } from './ingest-research-model';
import type { IngestRequest } from './ingest-model';

/** Only pending, user-created research can spend. A restart never opens a new AI round. */
export async function researchIngestSources(request: IngestRequest, progress: (message:string)=>void, signal: AbortSignal) {
  const research = request.aiResearch;
  if (!research || ['complete','failed'].includes(research.status)) return;
  const save = () => updateIngestRequest(request.id,current=>{current.aiResearch=research;});
  if (research.status === 'running') {
    research.status='complete';research.summary='Reusing saved research after interruption; no additional AI calls';
    await save();return;
  }
  if (!research.authorizedUntil || Date.parse(research.authorizedUntil) <= Date.now()) {
    research.status='complete';research.summary='Initial AI research window ended; background checks will not spend on AI';await save();return;
  }
  research.status='running';await save();
  const cache=await ingestQueryCache(request.id);
  const pool=new Map<string,SearchCandidate>();
  const collect=async(workId:string,query:string)=>{
    const work=request.works.find(work=>work.id===workId);if(!work)return;
    try {
      progress(`Researching ${work.title}: searching “${query}”`);
      const found=await cache.query(`${searchSourcesFingerprint()}:all:${query}`,()=>collectIngestListings(work,query,signal));
      for(const candidate of found) pool.set(researchKey(work.id,candidate.sourceUrl),{...candidate,workId:work.id});
    } catch(error) { if(signal.aborted)throw signal.reason;progress(`Provider query could not finish: ${error instanceof Error?error.message:String(error)}`); }
  };
  try {
    // At most two bounded result reviews and three refined queries, all in this user-triggered pass.
    for(let index=0;index<request.works.length;index+=3) await Promise.all(request.works.slice(index,index+3).map(work=>collect(work.id,work.title)));
    for(let round=0;round<2 && research.calls<2 && pool.size;round++) {
      if (Date.parse(research.authorizedUntil!) <= Date.now()) break;
      if(signal.aborted)throw signal.reason;
      const candidates=researchSample([...pool.values()],180);
      research.calls++;await save();
      progress(`AI source research ${research.calls}/2: interpreting ${candidates.length} listings and comparing coverage, release names, size, and swarm reports`);
      const review=await reviewIngestListings(request.prompt,request.works,request.qualityProfile,candidates,round===0,signal);
      for(const item of review.judgments) {
        const candidate=candidates.find(candidate=>candidate.id===item.candidateId && candidate.workId===item.workId);
        if(candidate)research.judgments[researchKey(item.workId,candidate.sourceUrl)]=item;
      }
      research.candidates=[...pool.values()].filter(candidate=>research.judgments[researchKey(candidate.workId,candidate.sourceUrl)]?.accepted).slice(0,240);
      research.summary=review.summary;await save();
      const queries=round===0?review.queries.slice(0,3):[];
      if(!queries.length)break;
      await Promise.all(queries.map(query=>collect(query.workId,query.query)));
    }
    research.status='complete';research.finishedAt=new Date().toISOString();
    progress(`AI research saved (${research.calls}/2 review calls). Automatic searches and retries will reuse it without more AI calls.`);
  } catch(error) {
    research.status='failed';research.summary=error instanceof Error?error.message:String(error);
    if(!signal.aborted)progress(`AI research stopped: ${research.summary}. Continuing with saved research and provider checks; no automatic AI retry.`);
  } finally {await save();}
}
export function researchSample(candidates: SearchCandidate[], limit:number) {
  const groups=new Map<string,SearchCandidate[]>();
  for(const candidate of [...candidates].sort((a,b)=>b.seeders-a.seeders)) {
    const season=candidate.name.match(/\bS(\d{1,2})|Season[ ._-]*(\d+)/i);
    const key=`${candidate.workId}:${season?.[1]||season?.[2]||'pack'}`;
    groups.set(key,[...(groups.get(key)||[]),candidate]);
  }
  const output:SearchCandidate[]=[];
  for(let depth=0;output.length<limit;depth++) {
    let added=false;
    for(const group of groups.values())if(group[depth] && output.length<limit){output.push(group[depth]);added=true;}
    if(!added)break;
  }
  return output;
}
