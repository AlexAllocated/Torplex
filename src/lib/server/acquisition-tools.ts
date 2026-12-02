import { plexManagementTools, executePlexManagementTool } from './plex-management';
import { mediaManagementTools, executeMediaManagementTool } from './media-management';
import { torplexManagementTools, executeTorplexManagement } from './torplex-management';
import { executeAcquisitionDownloadTool, acquisitionDownloadTools } from './acquisition-download-tools';
import { executeAcquisitionFallbackTool, acquisitionFallbackTools, getApprovedFallbackStatus } from './acquisition-fallbacks';
import { supplementSourceResults, hasEpisodeSearch } from './acquisition-search';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { catalogKey, unitKey, type IngestRequest, type IngestWork } from './ingest-model';
import type { AgentJournal, Presentation } from './acquisition-agent-model';
import { evidenceUrls, released, researchShow, workId } from './acquisition-catalog';
import { collectIngestListings, collectIngestSearchDiagnostics, searchSourcesFingerprint } from './torrent-search';
import { inspectIngestSource, enqueueIngestSource } from './batch';
import { ingestQueryCache } from './ingest-query-cache';
import { mediaFolder, planIngestFiles } from './ingest-files';
import { listIngestRequests, updateIngestRequest } from './ingest-store';
import { syncAcquisition, persistAcquisition } from './acquisition-sync';
import { normalizeQualityProfile, assessSearchQuality, searchQualityIsUsable } from '../search-quality';
import { validateToolArguments } from './acquisition-tool-specs';
import { conversationHistory } from './conversation-store';
import { assessManifestQuality, qualityView } from '../search-quality';
import { assertProbedMediaQuality } from './acquisition-evidence';

export type AcquisitionToolContext={request:IngestRequest;journal:AgentJournal;signal:AbortSignal;progress:(message:string)=>Promise<void>;toolCallId?:string};
const digest=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,20);
const page=(work:IngestWork,offset=0)=>({...work,units:work.units.slice(offset,offset+100),total:work.units.length,nextOffset:offset+100<work.units.length?offset+100:null});
export function acquisitionGaps(request:IngestRequest) {return request.works.flatMap(work=>work.units.filter(unit=>!['complete','queued','downloading','verifying','unresolved'].includes(unit.status)).map(unit=>({workId:work.id,key:unit.key,status:unit.status})));}
export function validatePresentation(request:IngestRequest,args:any): Presentation {
  if(!/^[a-z0-9][a-z0-9-]{0,79}$/.test(args.id))throw new Error('Presentation ID must contain lowercase letters, numbers and hyphens');
  if(!args.title.trim())throw new Error('Presentation title required');
  const existing=request.presentations?.find(p=>p.id===args.id);
  if(existing&&existing.title!==args.title)throw new Error('Keep the existing presentation title to preserve Plex identity');
  const seasons=new Map((existing?.seasons||[]).map(s=>[s.number,s]));
  for(const season of args.seasons){if(season.number<1||!season.title.trim())throw new Error('Named seasons start at 1');seasons.set(season.number,season);}
  const entries=new Map((existing?.entries||[]).map(e=>[`${e.season}:${e.episode}`,e]));
  for(const entry of args.entries){
    if(!seasons.has(entry.season)||entry.episode<1)throw new Error('Every entry needs a named season and positive episode number');
    const work=request.works.find(w=>w.id===entry.workId);
    if(!work?.units.some(u=>u.key===entry.unitKey))throw new Error('Presentation entries must reference real manifest units');
    entry.evidence=evidenceUrls(entry.evidence);if(!entry.evidence.length)throw new Error('Cite evidence for custom ordering');
    const key=`${entry.season}:${entry.episode}`;const previous=entries.get(key);
    if(previous&&(previous.workId!==entry.workId||previous.unitKey!==entry.unitKey))throw new Error('Cannot reassign an existing slot; preserve watch state or use a new presentation ID');
    entries.set(key,entry);
  }
  return {id:args.id,title:args.title,summary:args.summary,seasons:[...seasons.values()].sort((a,b)=>a.number-b.number),entries:[...entries.values()].sort((a,b)=>a.season-b.season||a.episode-b.episode),status:'pending'};
}
export async function executeAcquisitionTool(name:string,args:any,ctx:AcquisitionToolContext):Promise<any> {
  validateToolArguments(name,args);
  const {request:r,journal:j,signal}=ctx;
  signal.throwIfAborted();
  if(acquisitionDownloadTools.some(tool=>tool.name===name))return (await executeAcquisitionDownloadTool(name,args,ctx)).result;
  if(acquisitionFallbackTools.some(tool=>tool.name===name))return (await executeAcquisitionFallbackTool(name,args,ctx)).result;
  if(plexManagementTools.some(tool=>tool.name===name))return (await executePlexManagementTool(name,args,ctx)).result;
  if(mediaManagementTools.some(tool=>tool.name===name))return (await executeMediaManagementTool(name,args,ctx)).result;
  if(torplexManagementTools.some(tool=>tool.name===name))return (await executeTorplexManagement(name,args,ctx)).result;
  const getWork=(id:string)=>{const work=r.works.find(w=>w.id===id);if(!work)throw new Error('Work not found; save its researched manifest first');return work;};
  const unseal=()=>{r.agent!.manifestSealed=false;};
  if(name==='read_conversation')return conversationHistory(args.query,args.offset);
  if(name==='finish_management'){
    if(!args.summary.trim())throw new Error('Describe the verified management outcome');
    if(!args.verifiedCallIds.length&&!args.unresolved.length)throw new Error('Read back the result before finishing; include its successful call IDs');
    const allowed=new Set([...plexManagementTools,...mediaManagementTools,...torplexManagementTools,...acquisitionDownloadTools].map(tool=>tool.name));
    allowed.add('get_state');
    for(const id of args.verifiedCallIds){
      const call=j.calls[id];const result=call?.result as any;
      if(!call||!allowed.has(call.name)||call.turnId!==j.turnId||result===undefined||result?.error||result?.ok===false||result?.uncertain||result?.superseded)throw new Error('Verification must reference successful management calls from this user turn');
    }
    r.agent!.status='complete';r.agent!.activity=args.summary;r.agent!.finishedAt=new Date().toISOString();
    await persistAcquisition(r);
    return {finished:true,management:true,summary:args.summary,unresolved:args.unresolved,verifiedCallIds:args.verifiedCallIds,acquisitionGapsUnchanged:acquisitionGaps(r).length};
  }
  if(name==='answer_user'){
    if(!args.answer.trim()||args.reason.trim().length<8)throw new Error('Provide the answer and explain why no requested action remains');
    if(acquisitionGaps(r).length||r.works.length&&!r.agent!.manifestSealed)throw new Error('The ongoing acquisition still has missing entries or an unfinished manifest. Answer in a progress message, then continue the work or ask_user if blocked.');
    r.agent!.status='complete';r.agent!.activity=args.answer;r.agent!.finishedAt=new Date().toISOString();await persistAcquisition(r);
    return {answered:true,answer:args.answer};
  }
  if(name==='ask_user'){
    if(!args.question.trim())throw new Error('A question is required');
    r.agent!.status='paused';r.agent!.activity=args.question;await persistAcquisition(r);
    await updateIngestRequest(r.id,current=>{current.status='paused';current.message=args.question;});
    return {waiting:true,question:args.question};
  }
  if(name==='reopen_units'){
    const work=getWork(args.workId);
    if(!args.unitKeys.length||args.unitKeys.some((key:string)=>!work.units.some(u=>u.key===key)))throw new Error('Select real manifest entries');
    for(const unit of work.units)if(args.unitKeys.includes(unit.key)&&unit.status==='unresolved'){unit.status='missing';delete unit.unresolvedReason;}
    unseal();await persistAcquisition(r);return {reopened:work.units.filter(u=>args.unitKeys.includes(u.key)).map(u=>({key:u.key,status:u.status}))};
  }
  if(name==='get_state'){
    const {inventory}=await syncAcquisition(r,signal);
    const query=(args.query||'').toLowerCase();
    const relevant=(title:string)=>!query||title.toLowerCase().includes(query);
    return {request:{id:r.id,prompt:r.prompt,agent:r.agent,quality:r.qualityProfile},fallbacks:await getApprovedFallbackStatus(r.id),works:r.works.map(w=>({id:w.id,title:w.title,year:w.year,type:w.type,total:w.units.length,statuses:w.units.reduce((all:any,u)=>({...all,[u.status]:(all[u.status]||0)+1}),{})})),gaps:acquisitionGaps(r).slice(0,100),presentations:r.presentations?.map(p=>({id:p.id,title:p.title,seasons:p.seasons,entries:p.entries.length,status:p.status})),existingRequests:(await listIngestRequests()).filter(x=>x.id!==r.id&&!x.supersededBy&&x.status!=='cancelled'&&relevant(x.prompt)).slice(0,30).map(x=>({id:x.id,prompt:x.prompt,status:x.status,works:x.works.map(w=>({id:w.id,title:w.title,seasons:w.requiredSeasons})),presentations:x.presentations?.map(p=>({id:p.id,title:p.title}))})),library:inventory.filter(w=>w.source==='plex'&&relevant(w.title)).slice(0,100).map(w=>({id:w.id,title:w.title,year:w.year,type:w.type,seasons:w.seasons,compatible:w.compatible})),libraryTotal:inventory.filter(w=>w.source==='plex'&&relevant(w.title)).length};
  }
  if(name==='set_quality'){r.qualityProfile=normalizeQualityProfile(args);await persistAcquisition(r);return {quality:r.qualityProfile};}
  if(name==='lookup_show'){
    const found=await researchShow(args.title,args.year,args.tvmazeId,signal);
    if(!found.work)return found;
    j.catalogs[found.work.id]=found.work;
    return {catalogId:found.work.id,id:found.work.id,title:found.work.title,year:found.work.year,seasons:found.work.requiredSeasons,releasedEntries:found.work.units.length,guideUrl:found.work.guideUrl,note:"Use this catalogId in save_work, or read_catalog for episode details",futureCount:found.futureCount,excludedUnnumbered:found.excludedUnnumbered};
  }
  if(name==='read_catalog'){
    const work=j.catalogs[args.id]||getWork(args.id);return page(work,args.offset);
  }
  if(name==='save_work'){
    if(!args.title.trim())throw new Error('Title required');
    const evidence=evidenceUrls(args.evidence);let work:IngestWork;
    if(args.catalogId){
      const source=j.catalogs[args.catalogId];if(!source)throw new Error('Unknown researched catalog');
      if(args.type!==source.type||args.title!==source.title||args.year!==source.year)throw new Error('Use the exact identity returned by lookup_show');
      const units=source.units.filter(u=>(!args.seasons.length||args.seasons.includes(u.season))&&(!args.unitKeys.length||args.unitKeys.includes(u.key)));
      if(args.unitKeys.some((key:string)=>!units.some(u=>u.key===key)))throw new Error('Selected episodes are not in the released catalog');
      work={...source,units,allSeasons:!args.seasons.length&&!args.unitKeys.length,requiredSeasons:[...new Set(units.map(u=>u.season!))],notes:args.notes};
    } else {
      if(!evidence.length)throw new Error('Research and cite the media identity, release date and episode list first');
      work={id:'',title:args.title,year:args.year,type:args.type,searchQuery:args.title,notes:args.notes,requiredSeasons:[],catalogComplete:true,evidence,units:[]};
      if(args.type==='movie'){
        if(!released(args.releaseDate))throw new Error('Movie release date must be researched and already released');
        work.units=[{key:'movie',title:args.title,airdate:args.releaseDate,evidence,status:'missing'}];
      }else{
        for(const e of args.episodes){
          if(!released(e.releaseDate))continue;
          if(e.key!==unitKey(e.season,e.episode)||e.episode<1)throw new Error('Episode keys must match their normal season/episode numbers');
          work.units.push({key:e.key,title:e.title,season:e.season,episode:e.episode,airdate:e.releaseDate,evidence,status:'missing'});
        }
        work.requiredSeasons=[...new Set(work.units.map(u=>u.season!))];
      }
      work.id=workId(work);
    }
    if(!work.units.length)throw new Error('No released entries selected. Exclude this work or record the unsatisfied criterion when sealing the manifest.');
    if(new Set(work.units.map(u=>u.key)).size!==work.units.length)throw new Error('Duplicate episode identifiers');
    const previous=r.works.find(w=>catalogKey(w)===catalogKey(work));
    if(previous){
      work.id=previous.id;
      const units=new Map(previous.units.map(u=>[u.key,u]));for(const unit of work.units)units.set(unit.key,{...unit,...(units.get(unit.key)?{status:units.get(unit.key)!.status,unresolvedReason:units.get(unit.key)!.unresolvedReason}:{})});
      work.units=[...units.values()].sort((a,b)=>(a.season||0)-(b.season||0)||(a.episode||0)-(b.episode||0));
      work.requiredSeasons=[...new Set([...previous.requiredSeasons,...work.requiredSeasons])];
      r.works=r.works.map(w=>w.id===previous.id?work:w);
    }else r.works.push(work);
    r.catalogUpdatedAt=new Date().toISOString();unseal();await persistAcquisition(r);
    await syncAcquisition(r,signal);await ctx.progress(`Manifest saved: ${work.title} (${work.units.length} released entries)`);
    const saved=getWork(work.id);return {id:saved.id,title:saved.title,type:saved.type,total:saved.units.length,entries:saved.units.slice(0,100).map(u=>({key:u.key,status:u.status})),nextOffset:saved.units.length>100?100:null};
  }
  if(name==='adopt_request'){
    if(args.requestId===r.id)throw new Error('Cannot adopt the current request');
    const previous=(await listIngestRequests()).find(x=>x.id===args.requestId);
    if(!previous)throw new Error('Prior request not found');
    if(previous.supersededBy&&previous.supersededBy!==r.id)throw new Error(`Use latest request ${previous.supersededBy}`);
    if(r.adoptedRequestIds?.includes(previous.id)||r.parentRequestId===previous.id)return {adoptedRequestId:previous.id,works:r.works.map(w=>page(w)),presentations:r.presentations};
    const ids=new Map<string,string>();
    const merged=structuredClone(r.works);
    for(const old of previous.works){
      const existing=merged.find(w=>catalogKey(w)===catalogKey(old));
      if(existing){
        ids.set(old.id,existing.id);
        const known=new Set(existing.units.map(u=>u.key));existing.units.push(...structuredClone(old.units.filter(u=>!known.has(u.key))));
        existing.requiredSeasons=[...new Set([...existing.requiredSeasons,...old.requiredSeasons])];
      }else{merged.push(structuredClone(old));ids.set(old.id,old.id);}
    }
    const presentations=structuredClone(r.presentations||[]);
    for(const old of previous.presentations||[]){
      const copy=structuredClone(old);copy.entries=copy.entries.map(e=>({...e,workId:ids.get(e.workId)||e.workId}));
      const existing=presentations.find(p=>p.id===copy.id);
      if(existing){
        if(existing.title!==copy.title)throw new Error('Presentation identity conflict; preserve the existing view');
        for(const entry of copy.entries){
          const slot=existing.entries.find(e=>e.season===entry.season&&e.episode===entry.episode);
          if(slot&&(slot.workId!==entry.workId||slot.unitKey!==entry.unitKey))throw new Error('Presentation slot conflict; existing watch order is preserved');
          if(!slot)existing.entries.push(entry);
        }
        for(const season of copy.seasons)if(!existing.seasons.some(s=>s.number===season.number))existing.seasons.push(season);
      }else presentations.push(copy);
    }
    r.works=merged;r.presentations=presentations;
    for(const source of previous.sources)if(!r.sources.some(s=>s.queueId===source.queueId))r.sources.push({...structuredClone(source),workId:ids.get(source.workId)||source.workId});
    r.parentRequestId ||= previous.id;r.adoptedRequestIds=[...(r.adoptedRequestIds||[]),previous.id];
    unseal();await persistAcquisition(r);return {adoptedRequestId:previous.id,works:r.works.map(w=>page(w)),presentations:r.presentations};
  }
  if(name==='search_sources'){
    const work=getWork(args.workId);const query=args.query.trim();if(query.length<2)throw new Error('Search query too short');
    const cache=await ingestQueryCache(r.id);
    await ctx.progress(`Searching sources for ${work.title}: ${query}`);
    const sourceHealth: Array<{query:string;cached:boolean;checkedAt:string;diagnostics:ReturnType<typeof collectIngestSearchDiagnostics>}> = [];
    const search=async(text:string)=>{
      try {
        const result=await cache.queryWithDiagnostics(`agent:${searchSourcesFingerprint()}:${work.id}:${text}`,async()=>({
          candidates:await collectIngestListings(work,text,signal),diagnostics:collectIngestSearchDiagnostics(work.id,text),
        }));
        sourceHealth.push({query:text,cached:result.cached,checkedAt:new Date(result.at).toISOString(),diagnostics:result.diagnostics||[]});
        const found=result.candidates;
        if(!j.searches.some(s=>s.workId===work.id&&s.query===text))j.searches.push({workId:work.id,query:text,count:found.length});
        return found;
      }catch(error){
        if(signal.aborted)throw signal.reason;
        sourceHealth.push({query:text,cached:false,checkedAt:new Date().toISOString(),diagnostics:collectIngestSearchDiagnostics(work.id,text)});
        if(!j.searches.some(s=>s.workId===work.id&&s.query===text))j.searches.push({workId:work.id,query:text,count:0,error:error instanceof Error?error.message:String(error)});
        throw error;
      }
    };
    const results=await Promise.allSettled(query.toLowerCase()===work.title.toLowerCase()?[search(query)]:[search(query),search(work.title)]);
    const warnings=results.flatMap(result=>result.status==='rejected'?[result.reason instanceof Error?result.reason.message:String(result.reason)]:[]);
    for(const health of sourceHealth)for(const diagnostic of health.diagnostics)if(diagnostic.status==='error')warnings.push(`${diagnostic.provider}: ${diagnostic.message}`);
    if(results.every(result=>result.status==='rejected'))throw new Error(warnings.join('; '));
    const direct=results[0].status==='fulfilled'?results[0].value:[];
    const broad=results[1]?.status==='fulfilled'?results[1].value:[];
    const found=supplementSourceResults(work,query,direct,broad);
    const ordered=found.map(candidate=>({...candidate,id:'source-'+digest(`${work.id}:${candidate.sourceUrl}`),workId:work.id,quality:assessSearchQuality(r.qualityProfile,candidate.name,candidate.sizeBytes)})).sort((a,b)=>Number(searchQualityIsUsable(b.quality))-Number(searchQualityIsUsable(a.quality))||b.quality.score-a.quality.score||b.seeders-a.seeders);
    for(const candidate of ordered)j.candidates[candidate.id]=candidate;
    return {query,broadQuery:query===work.title?null:work.title,warnings:[...new Set(warnings)],sourceHealth,note:'Season tokens may not match episode tokens. Results include relevant plain-title matches. Reported seed counts are stale hints, not proof a torrent is unusable.',total:ordered.length,nextOffset:args.offset+60<ordered.length?args.offset+60:null,candidates:ordered.slice(args.offset,args.offset+60).map(c=>({id:c.id,name:c.name,seeders:c.seeders,leechers:c.leechers,sizeBytes:c.sizeBytes,provider:c.provider,quality:qualityView(c.quality)}))};
  }
  if(name==='search_episodes'){
    const work=getWork(args.workId);
    if(work.type!=='show'||args.unitKeys.some((key:string)=>!work.units.some(u=>u.key===key)))throw new Error('Choose real episodes from the saved manifest');
    const output=[];
    for(let index=0;index<args.unitKeys.length;index+=3){
      const batch=await Promise.all(args.unitKeys.slice(index,index+3).map(async(key:string)=>{
        try{return {unitKey:key,...await executeAcquisitionTool('search_sources',{workId:work.id,query:`${work.title} ${key}`,offset:0},ctx)};}
        catch(error){if(signal.aborted)throw signal.reason;return {unitKey:key,error:error instanceof Error?error.message:String(error)};}
      }));
      output.push(...batch.map(result=>({...result,candidates:result.candidates?.slice(0,12)})));
    }
    return {episodes:output,note:'Use search_sources with the exact episode query and offset to retrieve additional candidates.'};
  }
  if(name==='inspect_sources'){
    const results=[];
    for(let offset=0;offset<args.candidateIds.length;offset+=2){
      results.push(...await Promise.all(args.candidateIds.slice(offset,offset+2).map(async(candidateId:string)=>{
        try{return {candidateId,...await executeAcquisitionTool('inspect_source',{candidateId,offset:0},ctx)};}
        catch(error){if(signal.aborted)throw signal.reason;return {candidateId,error:error instanceof Error?error.message:String(error)};}
      })));
    }
    return {candidates:results};
  }
  if(name==='inspect_source'){
    const candidate=j.candidates[args.candidateId];if(!candidate)throw new Error('Candidate was not returned by a search');
    const output=(metadata:any)=>({...metadata,quality:metadata.error?null:qualityView(assessManifestQuality(r.qualityProfile,metadata,{sourceName:candidate.name})),files:metadata.files.slice(args.offset,args.offset+100),fileCount:metadata.files.length,nextOffset:args.offset+100<metadata.files.length?args.offset+100:null});
    if(j.inspections[candidate.id])return output(j.inspections[candidate.id]);
    await ctx.progress(`Inspecting torrent files: ${candidate.name}`);
    try{
      const metadata=await inspectIngestSource(candidate.sourceUrl,signal);
      const result={payloadName:metadata.payloadName,files:metadata.files};j.inspections[candidate.id]=result;return output(result);
    }catch(error){if(signal.aborted)throw signal.reason;const result={payloadName:'',files:[],error:error instanceof Error?error.message:String(error)};j.inspections[candidate.id]=result;return output(result);}
  }
  if(name==='queue_source'){
    const candidate=j.candidates[args.candidateId];if(!candidate)throw new Error('Candidate not found');
    const metadata=j.inspections[candidate.id];if(!metadata||metadata.error)throw new Error('Inspect a usable torrent manifest before queueing');
    if(args.reason.trim().length<8)throw new Error('Explain why the name and actual files match the requested media');
    const live=await syncAcquisition(r,signal);
    const work=getWork(candidate.workId);
    const previous=r.sources.find(s=>s.workId===work.id&&s.sourceUrl===candidate.sourceUrl&&s.unitKeys.every(k=>work.units.some(u=>u.key===k&&['complete','queued','downloading','verifying'].includes(u.status))));
    let plan:ReturnType<typeof planIngestFiles>;
    try { plan=planIngestFiles(work,metadata,{titleAccepted:true,mappings:args.mappings}); }
    catch(error) {
      const requestedKeys=args.mappings.flatMap((mapping:any)=>mapping.unitKeys);
      if(previous&&(!requestedKeys.length||requestedKeys.every((key:string)=>work.units.some(u=>u.key===key&&['complete','queued','downloading','verifying'].includes(u.status)))))return {queued:true,alreadyQueued:true,queueId:previous.queueId,unitKeys:previous.unitKeys};
      throw error;
    }
    const quality=assessManifestQuality(r.qualityProfile,metadata,{selectedFiles:plan.selectedFiles,sourceName:candidate.name});
    if(quality.status==='incompatible')throw new Error(`Selected files conflict with playback preferences: ${JSON.stringify(quality)}`);
    assertProbedMediaQuality(r.qualityProfile,j.probes?.[candidate.id],metadata.files,plan.selectedFiles);
    const base=work.type==='movie'?process.env.MOVIES_DIR||'/media/plex/Movies':process.env.TV_DIR||'/media/plex/TV Shows';
    const destination=join(base,mediaFolder(work));await mkdir(destination,{recursive:true});
    const failedAttempts=live.manifest.items.filter((item:any)=>item.ingest?.requestId===r.id&&item.ingest?.workId===work.id&&item.sourceUrl===candidate.sourceUrl&&live.state.items[item.id]?.status==='failed').length;
    const id=`agent-${digest(r.id+':'+work.id+':'+candidate.sourceUrl+':'+plan.unitKeys.join(',')+':'+failedAttempts)}`;
    const item=await enqueueIngestSource({id,requestId:r.id,workId:work.id,catalogKey:catalogKey(work),title:`${work.title} · ${plan.unitKeys.join(', ')}`,mediaType:work.type,sourceUrl:candidate.sourceUrl,destinationPath:destination,unitKeys:plan.unitKeys,approvedAt:r.approvedAt,selectedFiles:plan.selectedFiles,routes:plan.routes},signal);
    if(!r.sources.some(s=>s.queueId===item.id))r.sources.push({queueId:item.id,workId:work.id,sourceUrl:candidate.sourceUrl,unitKeys:plan.unitKeys,addedAt:new Date().toISOString()});
    for(const unit of work.units)if(plan.unitKeys.includes(unit.key)){unit.status='queued';delete unit.unresolvedReason;}
    await persistAcquisition(r);await ctx.progress(`Queued ${work.title}: ${plan.unitKeys.join(', ')}. Continuing with remaining gaps.`);
    return {queued:true,queueId:item.id,unitKeys:plan.unitKeys};
  }
  if(name==='mark_unresolved'){
    const work=getWork(args.workId);
    if(args.reason.trim().length<12)throw new Error('Give a useful reason and describe exhausted alternatives');
    if(!j.searches.some(s=>s.workId===work.id))throw new Error('Search for sources before giving up on released media');
    if(!args.unitKeys.length||args.unitKeys.some((key:string)=>!work.units.some(u=>u.key===key)))throw new Error('Select real manifest entries');
    const targetUnits=work.units.filter(u=>args.unitKeys.includes(u.key)&&['missing','unresolved'].includes(u.status));
    const available=[];
    for(const [id,metadata] of Object.entries(j.inspections)){
      const candidate=j.candidates[id];
      if(!candidate||candidate.workId!==work.id||metadata.error)continue;
      const attempted=Object.values(j.calls||{}).some(call=>{
        if(call.name!=='queue_source'||call.result===undefined)return false;
        try{return JSON.parse(call.arguments).candidateId===id;}catch{return false;}
      });
      if(attempted)continue;
      try{
        const plan=planIngestFiles({...work,units:targetUnits.map(u=>({...u,status:'missing' as const}))},metadata);
        if(assessManifestQuality(r.qualityProfile,metadata,{selectedFiles:plan.selectedFiles,sourceName:candidate.name}).status!=='incompatible')available.push({candidateId:id,unitKeys:plan.unitKeys});
      }catch{/* An inspection that cannot identify the requested files is not proof of coverage. */}
    }
    if(available.length)return {unresolvedRecorded:false,reason:'Inspected matching sources can still fill these entries. Attempt queue_source; a reported zero seed count is not proof of failure.',available};
    const unsearched=work.type==='show'?targetUnits.filter(u=>!hasEpisodeSearch(j.searches,work.id,u.season!,u.episode!)):[];
    if(unsearched.length)return {unresolvedRecorded:false,reason:'A season search is not an episode search. Search these exact released episodes before giving up; search_episodes can batch the checks.',queries:unsearched.map(u=>({unitKey:u.key,query:`${work.title} ${u.key}`}))};

    for(const unit of work.units)if(args.unitKeys.includes(unit.key)&&['missing','unresolved'].includes(unit.status)){unit.status='unresolved';unit.unresolvedReason=args.reason;}
    await persistAcquisition(r);return {unresolved:work.units.filter(u=>u.status==='unresolved').map(u=>({key:u.key,reason:u.unresolvedReason}))};
  }
  if(name==='save_presentation'){
    const presentation=validatePresentation(r,args);
    r.presentations=[...(r.presentations||[]).filter(p=>p.id!==presentation.id),presentation];unseal();await persistAcquisition(r);
    return {id:presentation.id,entries:presentation.entries.length,seasons:presentation.seasons,normalLibraryPreserved:true};
  }
  if(name==='seal_manifest'){
    if(!r.works.length&&!args.unresolvedCriteria.length)throw new Error('An empty manifest cannot fulfill the request');
    if(!args.summary.trim())throw new Error('Explain how the saved manifest covers the request');
    r.agent!.manifestSealed=true;r.agent!.scopeSummary=args.summary;r.agent!.unresolvedCriteria=args.unresolvedCriteria;
    await persistAcquisition(r);
    for(const id of new Set([...(r.adoptedRequestIds||[]),...(r.parentRequestId?[r.parentRequestId]:[])]))await updateIngestRequest(id,old=>{old.supersededBy=r.id;});
    return {sealed:true,remaining:acquisitionGaps(r).slice(0,100),unresolvedCriteria:args.unresolvedCriteria};
  }
  if(name==='finish'){
    await syncAcquisition(r,signal,{refreshInventory:true});
    if(!r.agent!.manifestSealed)throw new Error('Seal the complete researched manifest before finishing');
    const gaps=acquisitionGaps(r);if(gaps.length)return {finished:false,reason:'Continue searching or explicitly mark exhausted entries unresolved',remaining:gaps.slice(0,100),total:gaps.length};
    if(r.presentations?.some(p=>!p.entries.length))throw new Error('A requested presentation has no entries');
    r.agent!.status='complete';r.agent!.finishedAt=new Date().toISOString();r.agent!.activity=args.summary;
    await persistAcquisition(r);return {finished:true,summary:args.summary,unresolved:r.works.flatMap(w=>w.units.filter(u=>u.status==='unresolved').map(u=>({workId:w.id,key:u.key,reason:u.unresolvedReason}))),unresolvedCriteria:r.agent!.unresolvedCriteria};
  }
  throw new Error(`Unsupported tool ${name}`);
}
