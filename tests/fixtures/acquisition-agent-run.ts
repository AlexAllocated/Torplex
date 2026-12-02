import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { mkdtemp,mkdir,writeFile,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=await mkdtemp(join(tmpdir(),'torplex-agent-'));
process.env.BATCH_DIR=root;process.env.MOVIES_DIR=join(root,'Movies');process.env.TV_DIR=join(root,'TV');process.env.TORPLEX_INGEST_WORKER='false';
await mkdir(process.env.MOVIES_DIR);await mkdir(process.env.TV_DIR);
let enqueued=0;let queries=0;
const moviePath=join(process.env.MOVIES_DIR,'Example Movie.mkv');await writeFile(moviePath,'movie');
mock.module('../../src/lib/server/library-inventory',()=>({loadLibraryInventory:async()=>({warnings:[],items:[{id:'plex-movie',title:'Example Movie',year:2001,type:'movie',source:'plex',compatible:true,path:moviePath,seasons:[]}]})}));
mock.module('../../src/lib/server/torrent-search',()=>({collectIngestSearchDiagnostics:()=>[],searchSourcesFingerprint:()=>'test',collectIngestListings:async(work:any,query:string)=>{queries++;if(query==='provider-down')throw new Error('Search providers unavailable');return [{id:'raw',workId:work.id,name:'EX Show S01 1080p H264 WEB',sourceUrl:'magnet:?xt=urn:btih:abc',seeders:13,leechers:2,sizeBytes:2000000000,provider:'example'}];}}));
mock.module('../../src/lib/server/batch',()=>({
 root,buildStatus:async()=>({items:[],generatedAt:new Date().toISOString()}),prepareIngestProbeSource:async()=>{throw new Error('Unexpected probe in catalog test');},
 inspectIngestSource:async()=>({payloadName:'Unusual.Release',files:[{index:1,path:'Unusual.Release/Chapter.One.mkv',length:1000}]}),
 enqueueIngestSource:async(input:any)=>{
  const path=join(root,'manifest.json');const manifest=JSON.parse(await readFile(path,'utf8').catch(()=>' {"items":[]}'));
  const existing=manifest.items.find((i:any)=>i.id===input.id);if(existing)return existing;
  enqueued++;const item={id:input.id,sourceUrl:input.sourceUrl,ingest:{requestId:input.requestId,workId:input.workId,catalogKey:input.catalogKey,unitKeys:input.unitKeys}};
  manifest.items.push(item);await writeFile(path,JSON.stringify(manifest));return item;
 }
}));
mock.module('../../src/lib/server/acquisition-presentations',()=>({applyPresentation:async(_r:any,p:any)=>{p.status='pending';},refreshNormalLibraries:async()=>{}}));
const originalFetch=globalThis.fetch;
globalThis.fetch=(async(url:any)=>{
 const path=new URL(String(url)).pathname;
 if(path==='/search/shows')return Response.json([{show:{id:1,name:'Example Show',premiered:'2020-01-01',url:'https://www.tvmaze.com/shows/1'}}]);
 if(path==='/shows/1/episodes')return Response.json([
  {season:1,number:1,name:'First',airdate:'2020-01-01',url:'https://www.tvmaze.com/episodes/1'},
  {season:1,number:2,name:'Second',airdate:'2020-01-02',url:'https://www.tvmaze.com/episodes/2'},
  {season:2,number:1,name:'Future',airdate:'2099-01-01',url:'https://www.tvmaze.com/episodes/3'}]);
 throw new Error('Unexpected network call '+path);
}) as typeof fetch;
try{
 const {createIngestRequest,listIngestRequests,updateIngestRequest}=await import('../../src/lib/server/ingest-store');
 const {runAcquisitionAgent}=await import('../../src/lib/server/acquisition-agent');
 const {workId}=await import('../../src/lib/server/acquisition-catalog');
 const {loadAgentJournal,saveAgentJournal}=await import('../../src/lib/server/acquisition-journal');
 const {executeAcquisitionTool}=await import('../../src/lib/server/acquisition-tools');
 const showId=workId({title:'Example Show',year:2020,type:'show'});const movieId=workId({title:'Example Movie',year:2001,type:'movie'});
 const request=await createIngestRequest('Example Show season one and Example Movie, with an additional chronological presentation');
 const evidence=['https://example.com/catalog'];let round=0;
 const args=(title:string,type:string,year:number,catalogId:string|null)=>({title,type,year,catalogId,seasons:type==='show'?[1]:[],unitKeys:[],episodes:[],releaseDate:type==='movie'?'2001-01-01':null,evidence,notes:''});
 const steps:any[]=[
  ['get_state',{query:null}],['lookup_show',{title:'Example Show',year:2020,tvmazeId:null}],
  ['save_work',args('Example Show','show',2020,showId)],['save_work',args('Example Movie','movie',2001,null)],
  ['finish',{summary:'Premature'}],
  ['save_presentation',{id:'example-timeline',title:'Example Timeline',summary:'Movie and episode in chronology',seasons:[{number:1,title:'Origins'}],entries:[{workId:movieId,unitKey:'movie',season:1,episode:1,title:'Example Movie',summary:'',evidence},{workId:showId,unitKey:'S01E01',season:1,episode:2,title:'First',summary:'',evidence}]}],
  ['seal_manifest',{summary:'Both requested works and additional presentation are represented',unresolvedCriteria:[]}],
  ['finish',{summary:'Still missing sources'}],
  ['search_sources',{workId:showId,query:'EX Show S01',offset:0}],
  ['inspect_source',null],['queue_source',null],
  ['search_sources',{workId:showId,query:'Example Show S01E02',offset:0}],
  ['mark_unresolved',{workId:showId,unitKeys:['S01E02'],reason:'Broad season and specific episode searches did not find a usable file for episode two.'}],
  ['finish',{summary:'Movie present, first episode queued, second explicitly unresolved'}],
 ];
 const signal=new AbortController().signal;
 await runAcquisitionAgent(request,signal,{respond:async(history:any[])=>{
  assert(round<steps.length,'loop should finish');
  if(round>0)assert(history.some(i=>i.type==='function_call_output'&&i.call_id===`call-${round-1}`),'tool output returned to AI');
  if(round===5)assert(JSON.parse(history.at(-1).output).error.includes('Seal'));
  if(round===8)assert.equal(JSON.parse(history.at(-1).output).finished,false);
  if(round===11)assert.equal(enqueued,1,'queue must commit before next AI turn');
  const [name,initial]=steps[round];let parameters=initial;
  if(name==='inspect_source')parameters={candidateId:JSON.parse(history.at(-1).output).candidates[0].id,offset:0};
  if(name==='queue_source'){const source=history.findLast(i=>i.type==='function_call'&&i.name==='inspect_source');parameters={candidateId:JSON.parse(source.arguments).candidateId,reason:'The manifest identifies Chapter One as the first episode of the researched show',mappings:[{fileIndex:1,unitKeys:['S01E01']}]};}
  const index=round++;return {output:[{type:'reasoning',id:`reason-${index}`,encrypted_content:'opaque-test',summary:[]},{type:'function_call',call_id:`call-${index}`,name,arguments:JSON.stringify(parameters)}],usage:{input_tokens:10,output_tokens:5}};
 }});
 let saved=(await listIngestRequests())[0];assert.equal(saved.agent?.status,'complete');assert.equal(saved.agent?.calls,14);assert.equal(saved.agent?.inputTokens,140);
 assert.deepEqual(saved.works.find(w=>w.id===showId)!.units.map(u=>u.status),['queued','unresolved']);assert.equal(saved.works.find(w=>w.id===movieId)!.units[0].status,'complete');assert.equal(saved.presentations?.[0].entries.length,2);assert.equal(enqueued,1);assert.equal(queries,3);
 const {runToolAcquisition}=await import('../../src/lib/server/acquisition-worker');
 await runToolAcquisition(saved,signal);saved=(await listIngestRequests())[0];assert.equal(saved.agent?.calls,14);assert.equal(saved.status,'working');
 const journal=await loadAgentJournal(saved.id);assert(journal.history.some(i=>i.type==='reasoning'));assert.equal(Object.keys(journal.calls).length,14);
 // Replay the same queue action after an interrupted journal write: no duplicate queue item.
 const queueCall=journal.history.find(i=>i.type==='function_call'&&i.name==='queue_source');
 await executeAcquisitionTool('queue_source',JSON.parse(queueCall.arguments),{request:saved,journal,signal,progress:async()=>{}});assert.equal(enqueued,1);
 // Restart after dispatch but before saving its result: recover tools, never call the model.
 await updateIngestRequest(saved.id,r=>{r.agent!.status='running';});saved=(await listIngestRequests())[0];
 journal.history.push({type:'function_call',call_id:'recover-state',name:'get_state',arguments:'{"query":null}'});await saveAgentJournal(saved.id,journal);
 await runAcquisitionAgent(saved,signal,{respond:async()=>{throw new Error('Restart must not spend on AI');}});
 saved=(await listIngestRequests())[0];assert.equal(saved.status,'paused');assert.equal(saved.agent?.status,'paused');assert((await loadAgentJournal(saved.id)).history.some(i=>i.call_id==='recover-state'&&i.type==='function_call_output'));
 // User continuation can spend again and retains prior outputs/reasoning.
 const {resumeStoredIngestRequest}=await import('../../src/lib/server/ingest-store');
 await resumeStoredIngestRequest(saved.id,true);saved=(await listIngestRequests())[0];assert.equal(saved.agent?.status,'pending');assert.equal(saved.works.find(w=>w.id===showId)!.units[1].status,'missing');
 // Follow-up import merges new released scope and keeps presentation/source identity.
 await updateIngestRequest(saved.id,r=>{r.status='settled';});
 const next=await createIngestRequest('Add the newly released season to the existing entry');
 const nextJournal=await loadAgentJournal(next.id);const ctx={request:next,journal:nextJournal,signal,progress:async()=>{}};
 await executeAcquisitionTool('adopt_request',{requestId:saved.id},ctx);await executeAcquisitionTool('adopt_request',{requestId:saved.id},ctx);
 await executeAcquisitionTool('save_work',{...args('Example Show','show',2020,null),seasons:[],episodes:[{key:'S02E01',title:'Released Later',season:2,episode:1,releaseDate:'2021-01-01'}]},ctx);
 assert.equal(next.works.find(w=>w.id===showId)!.units.length,3);assert.equal(next.presentations![0].entries[1].workId,showId);
 await executeAcquisitionTool('seal_manifest',{summary:'Extended existing entry',unresolvedCriteria:[]},ctx);
 assert.equal((await listIngestRequests()).find(r=>r.id===saved.id)!.supersededBy,next.id);
 // A reused pack can supply newly added scope, and a failed transfer can be retried
 // without replaying an already committed queue operation.
 const nextCandidate={...Object.values(journal.candidates)[0],workId:showId};
 nextJournal.candidates[nextCandidate.id]=nextCandidate;
 nextJournal.inspections[nextCandidate.id]={payloadName:'Unusual.Release',files:[{index:2,path:'Unusual.Release/New.Season.mkv',length:1000}]};
 const queueArgs={candidateId:nextCandidate.id,reason:'The actual newly released episode file matches the added season',mappings:[{fileIndex:2,unitKeys:['S02E01']}]};
 await executeAcquisitionTool('queue_source',queueArgs,ctx);assert.equal(enqueued,2);
 const queued=next.sources.at(-1)!;
 await writeFile(join(root,'state.json'),JSON.stringify({items:{[queued.queueId]:{status:'failed'}}}));
 await executeAcquisitionTool('queue_source',queueArgs,ctx);assert.equal(enqueued,3);assert.notEqual(next.sources.at(-1)!.queueId,queued.queueId);
 await executeAcquisitionTool('queue_source',queueArgs,ctx);assert.equal(enqueued,3);

 const fallback=await executeAcquisitionTool('search_sources',{workId:showId,query:'provider-down',offset:0},ctx);assert(fallback.warnings.some((warning:string)=>warning.includes('providers unavailable')));
 assert(nextJournal.searches.some(search=>search.query==='provider-down'&&search.error));
 console.log('PASS: tool loop, released scope, mixed media, additive presentation, immediate queue, unresolved coverage, recovery, follow-up merge');
}finally{globalThis.fetch=originalFetch;await rm(root,{recursive:true,force:true});}
