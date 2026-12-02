import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextSearchTask, syncSearchTasks } from '../src/lib/server/ingest-search-state';
import { ingestQueryCache } from '../src/lib/server/ingest-query-cache';
import { episodeView, manifestView } from '../src/lib/ingest-view';
const request = (): any => ({ id:'test',status:'working',sources:[],works:[{id:'show',type:'show',catalogComplete:true,requiredSeasons:[1,2],units:[1,2].flatMap(season=>[1,2].map(episode=>({key:`S0${season}E0${episode}`,season,episode,status:'missing'})))}] });
test('restart resumes the unfinished task and skips completed search passes',()=>{
 const r=request();const tasks=syncSearchTasks(r);tasks[0].status='waiting';tasks[0].nextAttemptAt='2099-01-01';
 const task=nextSearchTask(r)!;task.status='searching';task.attempts=1;
 const recovered=JSON.parse(JSON.stringify(r));expect(nextSearchTask(recovered)?.id).toBe(task.id);
 expect(nextSearchTask(recovered)?.kind).toBe('season');expect(nextSearchTask(recovered)?.season).toBe(2);
 recovered.searchTasks.find((t:any)=>t.id===task.id).status='waiting';recovered.searchTasks.find((t:any)=>t.id===task.id).nextAttemptAt='2099-01-01';
 expect(nextSearchTask(recovered)?.kind).toBe('episode');
});
test('future episodes gain search tasks when eligible, and catalog growth preserves prior tasks',()=>{
 const r=request();r.works[0].units[0].status='unaired';syncSearchTasks(r);
 const original=r.searchTasks.find((t:any)=>t.id==='show:S01E01');expect(original.status).toBe('done');
 r.works[0].units[0].status='missing';syncSearchTasks(r);expect(original.status).toBe('pending');
 r.works[0].requiredSeasons.push(3);r.works[0].units.push({key:'S03E01',season:3,episode:1,status:'missing'});syncSearchTasks(r);
 expect(r.searchTasks.some((t:any)=>t.id==='show:S03E01')).toBe(true);expect(r.searchTasks.filter((t:any)=>t.id===original.id).length).toBe(1);
});
test('provider query results survive reopening the durable cache',async()=>{
 const root=await mkdtemp(join(tmpdir(),'torplex-query-'));const previous=process.env.BATCH_DIR;process.env.BATCH_DIR=root;
 try {let calls=0;const query=async()=>{calls++;return [{sourceUrl:'magnet:test'}] as any;};
  await (await ingestQueryCache('request-one')).query('all:Example Show',query);
  const restored=await ingestQueryCache('request-one');expect((await restored.query('all:Example Show',query))[0].sourceUrl).toBe('magnet:test');expect(calls).toBe(1);
 } finally {if(previous===undefined)delete process.env.BATCH_DIR;else process.env.BATCH_DIR=previous;await rm(root,{recursive:true,force:true});}
});
test('episode rows overlay live download progress while other episodes still need sources',()=>{
 const r=request();r.sources=[{workId:'show',queueId:'q1',unitKeys:['S01E01']}];
 const transfers=[{id:'q1',status:'active',progress:{percent:42,rate:'2 MiB/s',eta:'1m'}}];
 expect(episodeView(r,r.works[0],r.works[0].units[0],transfers)).toMatchObject({status:'downloading',percent:42});
 expect(episodeView(r,r.works[0],r.works[0].units[1],transfers).status).toBe('missing');
 r.works[0].units[0].status='complete';expect(episodeView(r,r.works[0],r.works[0].units[0],transfers).status).toBe('complete');
});

test('manifest aggregation deduplicates packs and preserves their tactical transfer identity', async()=>{
 const {manifestView}=await import('../src/lib/ingest-view');
 const r=request(); const w=r.works[0];
 r.sources=[{workId:'show',queueId:'pack',unitKeys:w.units.map((u:any)=>u.key)}];
 const transfers=[{id:'pack',status:'active',progress:{percent:45,rate:'8 MiB/s'}}];
 const view=manifestView(r,w,w.units,transfers);
 expect(view.linked.map(t=>t.id)).toEqual(['pack']);expect(view.active.length).toBe(1);
 expect(view.downloading).toBe(4);expect(view.percent).toBe(0);
 w.units[0].status='complete';
 expect(manifestView(r,w,w.units,transfers).percent).toBe(25);
 const recovered={...r,sources:[]};
 expect(manifestView(recovered,w,w.units,[{...transfers[0],ingest:{requestId:r.id,workId:w.id,unitKeys:[w.units[1].key]}}]).active[0].id).toBe('pack');
});
test('explicit unresolved reasons take precedence over stale searching tasks',()=>{
 const r=request();const w=r.works[0];w.units[0].status='unresolved';w.units[0].unresolvedReason='No usable sources';
 r.searchTasks=[{status:'searching',workId:w.id,kind:'series'}];
 expect(episodeView(r,w,w.units[0],[])).toMatchObject({status:'unresolved',label:'Unresolved'});
});
test('governor queued packs roll up to queued even while the AI is paused',()=>{
 const r=request();r.status='paused';const w=r.works[0];
 r.sources=[{workId:w.id,queueId:'pack',unitKeys:w.units.map((u:any)=>u.key)}];
 const transfers=[{id:'pack',status:'pending',progress:{percent:42,phase:'verifying',rate:'8 MiB/s',eta:'1m'}}];
 expect(episodeView(r,w,w.units[0],transfers)).toMatchObject({status:'queued',label:'Queued',percent:42,detail:'Waiting for an available download slot'});
 expect(episodeView(r,w,w.units[0],transfers).rate).toBeUndefined();
 expect(manifestView(r,w,w.units,transfers)).toMatchObject({status:'queued',label:'Queued',queued:4,downloading:0,waiting:0});
 expect(manifestView(r,w,w.units.filter((u:any)=>u.season===1),transfers)).toMatchObject({queued:2,status:'queued'});
});
test('mixed season counts distinguish downloading, queued, missing and complete episodes',()=>{
 const r=request();const w=r.works[0];w.units[3].status='complete';
 r.sources=[{workId:w.id,queueId:'running',unitKeys:[w.units[0].key]},{workId:w.id,queueId:'waiting',unitKeys:[w.units[1].key]}];
 const transfers=[{id:'running',status:'active'},{id:'waiting',status:'pending'}];
 expect(manifestView(r,w,w.units,transfers)).toMatchObject({status:'pending',label:'Finding sources',downloading:1,queued:1,waiting:1,complete:1});
 transfers[1].status='active';
 expect(manifestView(r,w,w.units,transfers)).toMatchObject({downloading:2,queued:0});
});
test('operator pauses and transfer changes are not counted as governor queued',()=>{
 const r=request();const w=r.works[0];r.sources=[{workId:w.id,queueId:'q',unitKeys:[w.units[0].key]}];
 for(const queueState of ['paused','held'] as const){
  const transfers=[{id:'q',status:'pending',queueState,progress:{percent:35,rate:'2 MiB/s',eta:'1m'}}];
  expect(episodeView(r,w,w.units[0],transfers)).toMatchObject({status:queueState,percent:35});
  expect(episodeView(r,w,w.units[0],transfers).eta).toBeUndefined();
  expect(manifestView(r,w,w.units.slice(0,1),transfers)).toMatchObject({status:queueState,queued:0,[queueState]:1});
  expect(manifestView(r,w,w.units,transfers)).toMatchObject({status:'pending',label:'Finding sources',waiting:3});
 }
});
test('saved downloading episodes keep their parent active while transfer telemetry loads',()=>{
 const r=request();const w=r.works[0];w.units=w.units.slice(0,2);w.units[0].status='downloading';w.units[1].status='queued';
 expect(manifestView(r,w,w.units,[])).toMatchObject({status:'active',label:'Downloading',downloading:1,queued:1});
});
test('a season exposes unfinished source work until every episode has a usable source',()=>{
 const r=request();const w=r.works[0];const season=w.units.slice(0,2);
 r.sources=[{workId:w.id,queueId:'running',unitKeys:[season[0].key]}];
 const transfers=[{id:'running',status:'active',progress:{percent:42,rate:'2 MiB/s'}}];
 expect(manifestView(r,w,season,transfers)).toMatchObject({status:'pending',label:'Finding sources',waiting:1,downloading:1});
 r.searchTasks=[{status:'searching',workId:w.id,kind:'episode',season:1,episode:2}];
 expect(manifestView(r,w,season,transfers)).toMatchObject({status:'searching',label:'Searching'});
 r.status='paused';
 expect(manifestView(r,w,season,transfers)).toMatchObject({label:'Search paused'});
 season[1].status='unresolved';
 expect(manifestView(r,w,season,transfers)).toMatchObject({status:'failed',label:'Unresolved',unresolved:1});
 // An unsuccessful search must not hide behind a healthy sibling transfer.
 season[1].status='queued';r.searchTasks=[];
 r.sources.push({workId:w.id,queueId:'failed',unitKeys:[season[1].key]});
 transfers.push({id:'failed',status:'failed'} as any);
 expect(manifestView(r,w,season,transfers)).toMatchObject({label:'Search paused',waiting:1});
 transfers[1].status='pending';
 expect(manifestView(r,w,season,transfers)).toMatchObject({status:'active',label:'Downloading',waiting:0,queued:1});
 expect(episodeView(r,w,season[0],transfers)).toMatchObject({status:'downloading',percent:42,rate:'2 MiB/s'});
 // Missing episodes in season 2 still hold the show summary at source finding.
 expect(manifestView(r,w,w.units,transfers)).toMatchObject({label:'Search paused',waiting:2});
});
test('incomplete guides and future episodes cannot appear fully handed off to downloads',()=>{
 const r=request();const w=r.works[0];w.units.forEach((u:any)=>u.status='queued');
 w.catalogComplete=false;
 expect(manifestView(r,w,w.units,[])).toMatchObject({status:'pending',label:'Guide incomplete'});
 w.units.forEach((u:any)=>u.status='complete');
 expect(manifestView(r,w,w.units,[])).toMatchObject({label:'Guide incomplete'});
 w.catalogComplete=true;
 expect(manifestView(r,w,[],[])).toMatchObject({label:'Guide incomplete',percent:0});
 w.units[0].status='unaired';w.units[1].status='downloading';
 expect(manifestView(r,w,w.units,[])).toMatchObject({label:'Awaiting release',unaired:1});
 w.units[0].status='verifying';w.units[1].status='queued';
 expect(manifestView(r,w,w.units,[])).toMatchObject({status:'organizing',label:'Verifying'});
 w.units.forEach((u:any)=>u.status='complete');
 expect(manifestView(r,w,w.units,[])).toMatchObject({status:'completed',label:'In Plex',percent:100});
});
test('parallel query-cache instances preserve distinct results and coalesce identical searches',async()=>{
 const root=await mkdtemp(join(tmpdir(),'torplex-query-race-'));const previous=process.env.BATCH_DIR;process.env.BATCH_DIR=root;
 try{let calls=0;const caches=await Promise.all([ingestQueryCache('race'),ingestQueryCache('race'),ingestQueryCache('race')]);
  await Promise.all(caches.map((cache,index)=>cache.query('q'+index,async()=>[{sourceUrl:'source'+index}] as any)));
  await Promise.all(caches.map(cache=>cache.query('shared',async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,5));return [];})));expect(calls).toBe(1);
  for(let i=0;i<3;i++)expect((await (await ingestQueryCache('race')).query('q'+i,async()=>{throw new Error('Lost persisted result');}))[0].sourceUrl).toBe('source'+i);
 }finally{if(previous===undefined)delete process.env.BATCH_DIR;else process.env.BATCH_DIR=previous;await rm(root,{recursive:true,force:true});}
});
