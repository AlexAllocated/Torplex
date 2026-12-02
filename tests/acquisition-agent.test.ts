import {expect,test} from 'bun:test';
import {validateToolArguments} from '../src/lib/server/acquisition-tool-specs';
import {released} from '../src/lib/server/acquisition-catalog';
import {linkPresentationFile} from '../src/lib/server/acquisition-presentations';
import {mkdtemp,mkdir,writeFile,readFile,stat,symlink,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('tool loop satisfies its completion contract and recovers without hidden AI calls',async()=>{
 const proc=Bun.spawn([process.execPath,'tests/fixtures/acquisition-agent-run.ts'],{cwd:process.cwd(),stdout:'pipe',stderr:'pipe'});
 const [out,err,status]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
 expect({status,err}).toEqual({status:0,err:''});expect(out).toContain('PASS: tool loop');
});
test('tool boundary rejects invalid types, extra fields, and unknown actions',()=>{
 expect(()=>validateToolArguments('queue_source',{candidateId:'x',reason:'valid reason',mappings:[],shell:'rm'})).toThrow('unexpected');
 expect(()=>validateToolArguments('save_work',{})).toThrow('required');
 expect(()=>validateToolArguments('exec',{})).toThrow('Unknown tool');
 expect(()=>validateToolArguments('read_catalog',{id:'x',offset:-1})).toThrow('out of range');
});
test('release filtering includes elapsed airtimes and excludes unknown/future releases',()=>{
 const now=new Date('2026-10-01T18:00:00Z');
 expect(released('2026-10-01T17:00:00Z',now)).toBe(true);expect(released('2026-10-01T19:00:00Z',now)).toBe(false);
 expect(released('',now)).toBe(false);expect(released('2099-01-01',now)).toBe(false);
});
test('additional views hard-link normal files, survive retries, and preserve existing different media',async()=>{
 const root=await mkdtemp(join(tmpdir(),'torplex-links-'));const normal=join(root,'Movies');const views=join(root,'Views');
 await mkdir(normal);await mkdir(views);const original=join(normal,'Movie.mkv');const target=join(views,'Custom','Season 01','Custom S01E01.mkv');
 try{
  await writeFile(original,'original-media');await linkPresentationFile(original,target,[normal],views);await linkPresentationFile(original,target,[normal],views);
  expect((await stat(original)).ino).toBe((await stat(target)).ino);expect(await readFile(original,'utf8')).toBe('original-media');
  const replacement=join(normal,'Other.mkv');await writeFile(replacement,'other');
  await expect(linkPresentationFile(replacement,target,[normal],views)).rejects.toThrow('preserved');expect(await readFile(target,'utf8')).toBe('original-media');
  await symlink(normal,join(views,'Escape'));await expect(linkPresentationFile(original,join(views,'Escape','Copy.mkv'),[normal],views)).rejects.toThrow('escapes');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('presentation worker verifies Plex metadata and keeps the ordinary movie in place',async()=>{
 const {applyPresentation}=await import('../src/lib/server/acquisition-presentations');
 const root=await mkdtemp(join(tmpdir(),'torplex-presentation-'));const movieRoot=join(root,'Movies');const tvRoot=join(root,'TV');const views=join(root,'Views');
 for(const dir of [movieRoot,tvRoot,views])await mkdir(dir);
 const movie=join(movieRoot,'Movie.mkv');await writeFile(movie,'video');await writeFile(join(movieRoot,'Movie.en.srt'),'captions');
 const previous={MOVIES_DIR:process.env.MOVIES_DIR,TV_DIR:process.env.TV_DIR,WATCHTHROUGHS_DIR:process.env.WATCHTHROUGHS_DIR};
 Object.assign(process.env,{MOVIES_DIR:movieRoot,TV_DIR:tvRoot,WATCHTHROUGHS_DIR:views});
 const originalFetch=globalThis.fetch;let scans=0;let unmatches=0;
 const target=join(views,'Timeline','Season 01','Timeline - S01E01 - Beginning.mkv');
 const show:any={ratingKey:'show',title:'Wrong automatic match',summary:''};const season:any={ratingKey:'season',index:1,title:'Season 1'};
 const episode:any={ratingKey:'episode',parentIndex:1,index:1,title:'Episode 1',viewCount:4,Media:[{Part:[{file:target}]}]};
 globalThis.fetch=(async(input:any,init:any)=>{
  const url=new URL(String(input));const path=url.pathname;
  if(path==='/library/sections')return Response.json({MediaContainer:{Directory:[{key:'3',type:'show',Location:[{path:views}]}]}});
  if(path==='/library/sections/3/refresh'){scans++;return Response.json({});}
  if(path==='/library/sections/3/all'&&init?.method==='PUT'){
   const item=url.searchParams.get('id')==='show'?show:url.searchParams.get('id')==='season'?season:episode;
   for(const field of ['title','summary'])if(url.searchParams.has(field+'.value')){expect(url.searchParams.get(field+'.locked')).toBe('1');item[field]=url.searchParams.get(field+'.value');}
   return Response.json({});
  }
  if(path==='/library/sections/3/all'||path==='/library/metadata/show')return Response.json({MediaContainer:{Metadata:[show]}});
  if(path==='/library/metadata/show/children')return Response.json({MediaContainer:{Metadata:[season]}});
  if(path==='/library/metadata/show/allLeaves')return Response.json({MediaContainer:{Metadata:[episode]}});
  if(path==='/library/metadata/show/unmatch'){unmatches++;return Response.json({});}
  throw new Error('Unexpected Plex operation '+path);
 }) as typeof fetch;
 try{
  const presentation:any={id:'timeline',title:'Timeline',summary:'Chronological view',seasons:[{number:1,title:'Origins'}],entries:[{workId:'movie',unitKey:'movie',season:1,episode:1,title:'Beginning',summary:'Movie in context',evidence:['https://example.com']}],status:'pending'};
  const request:any={works:[{id:'movie',title:'Movie',year:2001,type:'movie',units:[{key:'movie',status:'complete'}]}]};
  const inventory:any=[{source:'plex',title:'Movie',year:2001,type:'movie',path:movie,compatible:true}];
  await applyPresentation(request,presentation,inventory,new AbortController().signal);
  expect(presentation.status).toBe('complete');expect(show.title).toBe('Timeline');expect(season.title).toBe('Origins');expect(episode.title).toBe('Beginning');expect(episode.viewCount).toBe(4);
  expect((await stat(movie)).ino).toBe((await stat(target)).ino);expect(await readFile(target.replace('.mkv','.en.srt'),'utf8')).toBe('captions');
  await applyPresentation(request,presentation,inventory,new AbortController().signal);expect(scans).toBe(1);expect(unmatches).toBe(1);
  expect(await readFile(movie,'utf8')).toBe('video');
 }finally{
  globalThis.fetch=originalFetch;for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}await rm(root,{recursive:true,force:true});
 }
});

test('large agent context retains paired recent calls, opaque reasoning and durable manifest pointers',async()=>{
 const {acquisitionModelHistory}=await import('../src/lib/server/acquisition-agent');
 const history:any[]=[{role:'user',content:'Full series'}];
 for(let i=0;i<30;i++)history.push({type:'reasoning',id:`r${i}`,encrypted_content:'opaque',summary:[]},{type:'function_call',call_id:`c${i}`,name:'search_sources',arguments:'{}'},{type:'function_call_output',call_id:`c${i}`,output:'x'.repeat(9000)});
 const request:any={works:[{id:'show',title:'Show',type:'show',units:[{status:'queued'}]}],agent:{manifestSealed:true},presentations:[]};
 const journal:any={history,searches:[],evidence:[]};const folded=acquisitionModelHistory(request,journal);
 expect(folded.length).toBeLessThan(history.length);expect(folded[1].content).toContain('show');expect(folded.some(i=>i.type==='reasoning'&&i.id==='r29')).toBe(true);
 const ids=new Set(folded.filter(i=>i.type==='function_call').map(i=>i.call_id));expect(folded.filter(i=>i.type==='function_call_output').every(i=>ids.has(i.call_id))).toBe(true);
 expect(history.length).toBe(91);
});

test('season-token searches are supplemented with actual episode listings',async()=>{
 const {supplementSourceResults}=await import('../src/lib/server/acquisition-search');
 const work:any={requiredSeasons:[11]};
 const candidates:any[]=[{name:'Example Show S11E01 720p H264',sourceUrl:'magnet:one',seeders:3},{name:'Example Show S12E01',sourceUrl:'magnet:two',seeders:4}];
 expect(supplementSourceResults(work,'Example Show S11',[],candidates).map(c=>c.sourceUrl)).toEqual(['magnet:one']);
});
test('giving up requires episode searches and cannot discard inspected coverage due to seed counts',async()=>{
 const {executeAcquisitionTool}=await import('../src/lib/server/acquisition-tools');
 const work:any={id:'show',title:'Example Show',year:2020,type:'show',units:[{key:'S01E01',season:1,episode:1,title:'First',status:'missing'}]};
 const request:any={works:[work],qualityProfile:{preset:'compatibility',minimumResolution:480,maximumResolution:1080,codec:'h264',hdrMode:'avoid',directPlay:true}};
 const journal:any={searches:[{workId:'show',query:'Example Show S01'}],inspections:{},candidates:{}};
 const ctx:any={request,journal,signal:new AbortController().signal};const args={workId:'show',unitKeys:['S01E01'],reason:'Season query did not return working sources'};
 const blocked=await executeAcquisitionTool('mark_unresolved',args,ctx);expect(blocked.unresolvedRecorded).toBe(false);expect(blocked.queries[0].query).toBe('Example Show S01E01');
 journal.candidates.source={workId:'show',name:'Example Show S01 720p H264',sizeBytes:1000,seeders:0};
 journal.inspections.source={payloadName:'Example.Show.S01',files:[{index:1,path:'Example.Show.S01E01.mkv',length:1000}]};
 const available=await executeAcquisitionTool('mark_unresolved',args,ctx);expect(available.available[0].candidateId).toBe('source');expect(available.reason).toContain('zero seed count');
 journal.calls={failed:{name:'queue_source',arguments:JSON.stringify({candidateId:'source'}),result:{error:'Download service unavailable'}}};
 const afterFailure=await executeAcquisitionTool('mark_unresolved',args,ctx);expect(afterFailure.queries[0].unitKey).toBe('S01E01');expect(afterFailure.available).toBeUndefined();
});


test('direct and broad queries deduplicate opaque sources by torrent identity',async()=>{
 const {supplementSourceResults}=await import('../src/lib/server/acquisition-search');
 const work:any={requiredSeasons:[1]};
 const candidate:any={name:'Example Show S01E01',infoHash:'a'.repeat(40),seeders:2,sourceUrl:'prowlarr://source/'+ 'b'.repeat(64)};
 const result=supplementSourceResults(work,'Example Show S01',[candidate],[{...candidate,seeders:8,sourceUrl:'prowlarr://source/'+'c'.repeat(64)}]);
 expect(result).toHaveLength(1);expect(result[0].seeders).toBe(8);
});
