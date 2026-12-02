import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcquisitionToolContext } from '../../src/lib/server/acquisition-tools';
import type { ProbeResult } from '../../src/lib/server/acquisition-source-probe';
import type { IngestRequest, IngestWork } from '../../src/lib/server/ingest-model';

const root=await mkdtemp(join(tmpdir(),'torplex-fallback-tests-'));
process.env.TORPLEX_INGEST_WORKER='false';process.env.BATCH_DIR=root;
const {executeAcquisitionFallbackTool,runApprovedFallbacks,getApprovedFallbackStatus}=await import('../../src/lib/server/acquisition-fallbacks');
const {createIngestRequest,updateIngestRequest,listIngestRequests}=await import('../../src/lib/server/ingest-store');
const {newAgentJournal}=await import('../../src/lib/server/acquisition-agent-model');
const {saveAgentJournal}=await import('../../src/lib/server/acquisition-journal');
const {catalogKey}=await import('../../src/lib/server/ingest-model');
const {sendConversationMessage}=await import('../../src/lib/server/conversation-store');
const signal=()=>new AbortController().signal;
const json=async(path:string)=>JSON.parse(await readFile(path,'utf8'));
const write=async(path:string,value:unknown)=>writeFile(path,JSON.stringify(value));
let scenarioNumber=0;
async function setup(name:string,options:{speed?:number;alternatives?:number}={}){
  const directory=join(root,`${scenarioNumber++}-${name}`);await mkdir(directory);process.env.BATCH_DIR=directory;
  const request=await createIngestRequest('Find both episodes of Test Show');
  const work:IngestWork={id:'test-work',title:'Test Show',type:'show',year:2020,searchQuery:'Test Show',notes:'',requiredSeasons:[1],catalogComplete:true,
    units:[{key:'S01E01',title:'One',season:1,episode:1,status:'downloading'},{key:'S01E02',title:'Two',season:1,episode:2,status:'downloading'}]};
  const old={id:'original-queue',sourceUrl:'magnet:?xt=urn:btih:original',title:'Test Show Season 1',destination:{type:'show',path:'/fictional/Test Show (2020)'},
    ingest:{requestId:request.id,workId:work.id,catalogKey:catalogKey(work),unitKeys:work.units.map(unit=>unit.key)}};
  Object.assign(request,{status:'settled',works:[work],sources:[{queueId:old.id,workId:work.id,sourceUrl:old.sourceUrl,unitKeys:old.ingest.unitKeys,addedAt:request.createdAt}]});
  request.agent!.status='complete';await updateIngestRequest(request.id,r=>Object.assign(r,request));
  await write(join(directory,'manifest.json'),{items:[old]});await write(join(directory,'state.json'),{items:{[old.id]:{status:'active'}}});
  const journal=newAgentJournal();journal.probes={};
  for(let index=1;index<=(options.alternatives||1);index++){
    const id=`alternative-${index}`;
    journal.candidates[id]={id,workId:work.id,name:'Test.Show.S01.1080p.x264',sourceUrl:`magnet:?xt=urn:btih:alternate${index}`,descriptionUrl:'',providerUrl:'',provider:'test',sizeBytes:2_000_000,seeders:5,leechers:0,publishedAt:0};
    journal.inspections[id]={payloadName:'Test.Show.S01.1080p.x264',files:[{index:1,path:'Test.Show.S01E01.1080p.x264.mkv',length:1_000_000},{index:2,path:'Test.Show.S01E02.1080p.x264.mkv',length:1_000_000}]};
    journal.probes[id]={fingerprint:String(index).repeat(64),startedAt:'2026-10-24T00:00:00Z',finishedAt:'2026-10-24T00:00:10Z',elapsedSeconds:10,selectedFiles:[1],downloadedBytes:1_000_000,newBytes:1_000_000,averageBytesPerSecond:options.speed||256*1024,peakBytesPerSecond:512*1024,peers:4,seeders:3,samples:10,stoppedBecause:'deadline',exitCode:0,gracefulStop:true,resumeControlPresent:true,retained:true,media:{status:'insufficient-data'},note:'Synthetic fixture'} satisfies ProbeResult;
  }
  await saveAgentJournal(request.id,journal);
  let now=Date.parse('2026-10-24T01:00:00Z');let replaceCount=0;const calls:string[]=[];
  const telemetry:any={queueId:old.id,status:'active',held:false,controlState:null,error:null,progress:{downloadedBytes:1000,bytesPerSecond:0,observedAt:new Date(now).toISOString()},association:old.ingest};
  let beforeGet:((query:string)=>Promise<void>)|undefined;
  let onReplace:((args:any,ctx:AcquisitionToolContext,newId:string)=>Promise<void>)|undefined;
  let replaceError:Error|undefined;
  const execute:NonNullable<Parameters<typeof runApprovedFallbacks>[2]>['execute']=async(name,args,ctx)=>{
    calls.push(name);
    if(name==='get_downloads'){await beforeGet?.(args.query);return {handled:true,result:{downloads:[structuredClone(telemetry)]}};}
    assert.equal(name,'replace_source','background work may only read telemetry and use the approved handoff');
    replaceCount++;
    const candidate=ctx.journal.candidates[args.candidateId];assert(candidate,'saved candidate must be rehydrated');
    const probe=ctx.journal.probes![args.candidateId];assert(probe?.newBytes>0,'saved probe must be rehydrated');
    const persisted=await json(join(directory,'approved-fallbacks',`${request.id}.json`));
    const attempt=persisted.plans[0].attempts.at(-1);assert.equal(attempt.status,'dispatching','attempt must be durable before mutation');
    const hash=createHash('sha256').update(`${args.queueId}:${probe.fingerprint}:S01E01,S01E02`).digest('hex').slice(0,24);const id=`replace-${hash}`;
    assert.equal(attempt.newQueueId,id);assert.equal(attempt.candidateId,args.candidateId);
    if(onReplace)await onReplace(args,ctx,id);
    else if(!replaceError){
      const manifest=await json(join(directory,'manifest.json'));manifest.items.push({...old,id,sourceUrl:candidate.sourceUrl});await write(join(directory,'manifest.json'),manifest);
      const state=await json(join(directory,'state.json'));state.items[args.queueId]={status:'failed',replacementQueueId:id,error:'Superseded by replacement'};state.items[id]={status:'pending'};await write(join(directory,'state.json'),state);
      Object.assign(telemetry,{queueId:id,status:'pending',error:null});
    }
    if(replaceError)throw replaceError;
    return {handled:true,result:{replaced:true,queueId:id,previousQueueId:args.queueId,oldPartialPreserved:true}};
  };
  const ctx:AcquisitionToolContext={request,journal,signal:signal(),progress:async()=>{}};
  const args={queueId:old.id,candidates:Object.keys(journal.candidates).map(candidateId=>({candidateId,mappings:[{fileIndex:1,unitKeys:['S01E01']},{fileIndex:2,unitKeys:['S01E02']}]})),reason:'These tested alternatives cover the same full season'};
  const deps={execute,now:()=>now};
  return {request,work,journal,ctx,args,directory,old,telemetry,calls,deps,
    register:()=>executeAcquisitionFallbackTool('register_fallbacks',args,ctx,deps),run:()=>runApprovedFallbacks(request,signal(),deps),
    status:async()=> (await getApprovedFallbackStatus(request.id))[0],
    count:()=>replaceCount,setBeforeGet:(fn:typeof beforeGet)=>{beforeGet=fn;},setOnReplace:(fn:typeof onReplace)=>{onReplace=fn;},setReplaceError:(error:Error)=>{replaceError=error;},
    at:(seconds:number,bytes=1000,rate=0)=>{now=Date.parse('2026-10-24T01:00:00Z')+seconds*1000;telemetry.progress={downloadedBytes:bytes,bytesPerSecond:rate,observedAt:new Date(now).toISOString()};},
    state:async(value:any)=>write(join(directory,'state.json'),{items:{[old.id]:value}}),
    change:async(fn:(r:IngestRequest)=>void)=>updateIngestRequest(request.id,fn)};
}

try{
  // Registration is an authorization boundary: scope, probe, and actual sampled
  // media evidence must agree, and a title alone never makes a fallback eligible.
  for(const scenario of ['missing-inspection','zero-byte-probe','failed-probe','unbounded-probe','different-work','missing-episode','known-bad-quality','measured-bad-quality','same-source','same-magnet-other-tracker','duplicate-mapping']){
    const f=await setup(scenario);const id='alternative-1';
    if(scenario==='missing-inspection')delete f.journal.inspections[id];
    if(scenario==='zero-byte-probe')f.journal.probes![id].newBytes=0;
    if(scenario==='failed-probe')f.journal.probes![id].stoppedBecause='error';
    if(scenario==='unbounded-probe')f.journal.probes![id].elapsedSeconds=900;
    if(scenario==='different-work')f.journal.candidates[id].workId='other';
    if(scenario==='missing-episode')f.args.candidates[0].mappings.pop();
    if(scenario==='known-bad-quality')f.journal.inspections[id].files[0].path='Test.Show.S01E01.2160p.HEVC.HDR.mkv';
    if(scenario==='measured-bad-quality')f.journal.probes![id].media={status:'readable-partial',streams:[{codec_type:'video',codec_name:'hevc',height:2160,color_transfer:'smpte2084',pix_fmt:'yuv420p10le'}]};
    if(scenario==='same-source')f.journal.candidates[id].sourceUrl=f.old.sourceUrl;
    if(scenario==='same-magnet-other-tracker')f.journal.candidates[id].sourceUrl=`${f.old.sourceUrl}&tr=https://different-tracker.invalid`;
    if(scenario==='duplicate-mapping')f.args.candidates[0].mappings.push(f.args.candidates[0].mappings[0]);
    await assert.rejects(f.register);assert.equal(f.count(),0);
  }
  {
    const f=await setup('catalog-mismatch');const manifest=await json(join(f.directory,'manifest.json'));manifest.items[0].ingest.catalogKey='show:other:2020';await write(join(f.directory,'manifest.json'),manifest);await assert.rejects(f.register,/matching catalog/);
  }
  {
    const f=await setup('stalled');await f.register();
    // Clearing the AI journal proves a later timer needs only its durable approved snapshot.
    await saveAgentJournal(f.request.id,newAgentJournal());
    for(let seconds=0;seconds<600;seconds+=60){f.at(seconds);await f.run();assert.equal(f.count(),0);}
    f.at(600);await f.run();assert.equal(f.count(),1);assert.equal((await f.status()).attempts[0].status,'committed');
    const updated=(await listIngestRequests())[0];assert.equal(updated.status,'working');assert.equal(updated.agent!.status,'complete');
    f.at(660);await f.run();assert.equal(f.count(),1);assert(f.calls.every(name=>['get_downloads','replace_source'].includes(name)));
  }
  {
    const f=await setup('frequent-ticks');await f.register();
    for(let seconds=0;seconds<=600;seconds+=5){f.at(seconds);await f.run();}
    assert.equal(f.count(),1,'sampling more frequently must still retain ten minutes of evidence');
  }
  for(const scenario of ['pending','paused','held','cancelled','superseded','organizing','completed','failed-import','stale-failure-now-pending']){
    const f=await setup(scenario);await f.register();
    f.telemetry.status=['pending','paused','organizing','completed'].includes(scenario)?scenario:'failed';
    if(scenario==='held')f.telemetry.held=true;
    if(scenario==='cancelled')await f.state({status:'failed',cancelledAt:'2026-10-24',error:'Cancelled by operator'});
    if(scenario==='superseded')await f.state({status:'failed',replacementQueueId:'manual-replacement'});
    if(scenario==='failed-import')await f.state({status:'failed',importStartedAt:'2026-10-24',error:'Plex refresh failed after import began'});
    if(scenario==='stale-failure-now-pending')await f.state({status:'pending'});
    for(let seconds=0;seconds<=660;seconds+=60){f.at(seconds);await f.run();}
    assert.equal(f.count(),0,scenario);
  }
  for(const scenario of ['slow-faster','slow-insufficient-alternative','healthy']){
    const f=await setup(scenario,{speed:scenario==='slow-insufficient-alternative'?64*1024:256*1024});await f.register();
    const rate=scenario==='healthy'?32*1024:8*1024;
    for(let seconds=0;seconds<=600;seconds+=60){f.at(seconds,1000+seconds*rate,rate);await f.run();}
    assert.equal(f.count(),scenario==='slow-faster'?1:0,scenario);
  }
  for(const scenario of ['stale-observation','gap-resets-window','byte-reset','inactive-resets-window']){
    const f=await setup(scenario);await f.register();
    for(let seconds=0;seconds<600;seconds+=60){f.at(seconds);await f.run();}
    f.at(scenario==='gap-resets-window'?900:600,scenario==='byte-reset'?0:1000);
    if(scenario==='stale-observation')f.telemetry.progress.observedAt='2026-10-24T00:00:00Z';
    if(scenario==='inactive-resets-window')f.telemetry.status='pending';
    await f.run();assert.equal(f.count(),0,scenario);
    f.telemetry.status='active';f.at(960,scenario==='byte-reset'?0:1000);await f.run();assert.equal(f.count(),0,scenario);
  }
  {
    const f=await setup('recovered-before-dispatch');await f.register();for(let seconds=0;seconds<600;seconds+=60){f.at(seconds);await f.run();}
    f.at(600);f.setBeforeGet(async query=>{if(query)f.telemetry.progress={downloadedBytes:5000,bytesPerSecond:128*1024,observedAt:f.telemetry.progress.observedAt};});
    await f.run();assert.equal(f.count(),0);
  }
  {
    const f=await setup('failed-immediately');await f.register();f.telemetry.status='failed';await f.state({status:'failed',error:'Peer connection failed'});await f.run();assert.equal(f.count(),1);
  }
  for(const scenario of ['agent-pending','agent-running','request-cancelled','unapproved','pending-user','paused-ai']){
    const f=await setup(scenario);await f.register();f.telemetry.status='failed';
    if(scenario==='agent-pending'||scenario==='agent-running')await f.change(r=>{r.agent!.status=scenario==='agent-pending'?'pending':'running';});
    if(scenario==='request-cancelled')await f.change(r=>{r.status='cancelled';});
    if(scenario==='unapproved')await f.change(r=>{r.approvedAt='';});
    if(scenario==='pending-user'){await sendConversationMessage('Please change what we download',false,'new-steer');await f.change(r=>{r.agent!.status='complete';});}
    if(scenario==='paused-ai')await f.change(r=>{r.agent!.status='paused';r.status='paused';});
    await f.run();assert.equal(f.count(),scenario==='paused-ai'?1:0,scenario);
  }
  {
    const f=await setup('steer-before-claim');await f.register();f.telemetry.status='failed';let sent=false;
    f.setBeforeGet(async query=>{if(query&&!sent){sent=true;await sendConversationMessage('Stop and inspect this source first',false,'late-steer');}});
    await f.run();assert.equal(f.count(),0);assert.equal((await f.status()).attempts.length,0);
  }
  {
    const f=await setup('other-request-ai-priority');await f.register();f.telemetry.status='failed';
    await createIngestRequest('New request being handled by AI');await f.run();assert.equal(f.count(),0);
  }
  {
    const f=await setup('once-only-interruption',{alternatives:2});await f.register();f.telemetry.status='failed';f.setReplaceError(new Error('simulated crash before handoff'));
    await f.run();assert.equal(f.count(),1);await f.run();assert.equal(f.count(),1);
    f.at(601);await f.run();assert.equal(f.count(),2); // Different approved candidate only.
    await f.register();f.at(1202);await f.run();assert.equal(f.count(),2);
    const attempts=(await f.status()).attempts;assert.deepEqual(attempts.map(a=>a.candidateId),['alternative-1','alternative-2']);assert(attempts.every(a=>a.status==='interrupted'));
  }
  {
    const f=await setup('commit-before-crash');await f.register();f.telemetry.status='failed';
    f.setOnReplace(async(args,ctx,newId)=>{
      const manifest=await json(join(f.directory,'manifest.json'));manifest.items.push({...f.old,id:newId,sourceUrl:ctx.journal.candidates[args.candidateId].sourceUrl});await write(join(f.directory,'manifest.json'),manifest);
      await f.state({status:'failed',replacementQueueId:newId});throw new Error('simulated lost success response');
    });
    await f.run();assert.equal((await f.status()).attempts[0].status,'committed');await f.run();assert.equal(f.count(),1);
    assert.equal((await listIngestRequests())[0].status,'working');
    // A crash immediately after the fallback's own state commit can leave this
    // secondary request wake unwritten. Recovery must still finish that step.
    await f.change(r=>{r.status='settled';});await f.run();assert.equal((await listIngestRequests())[0].status,'working');assert.equal(f.count(),1);
  }
  {
    const f=await setup('in-flight-handoff',{alternatives:2});await f.register();f.telemetry.status='failed';
    f.setOnReplace(async(args,_ctx,newId)=>{const dir=join(f.directory,'control','replacements');await mkdir(dir,{recursive:true});await write(join(dir,'operation.json'),{id:'operation',oldId:args.queueId,newId,phase:'hold'});throw new Error('process stopped during hold');});
    await f.run();f.at(601);await f.run();assert.equal(f.count(),1);
    await write(join(f.directory,'control','replacements','operation.ack'),{status:'aborted'});await f.run();assert.equal(f.count(),2);
  }
  {
    const f=await setup('parallel-ticks');await f.register();f.telemetry.status='failed';await Promise.all([f.run(),f.run(),f.run()]);assert.equal(f.count(),1);
  }
  {
    const f=await setup('changed-quality');await f.register();f.telemetry.status='failed';await f.change(r=>{r.qualityProfile.codec='h265';});await f.run();assert.equal(f.count(),0);assert.equal((await f.status()).status,'exhausted');
  }
  console.log('PASS: deterministic approved fallback boundaries');
}finally{await rm(root,{recursive:true,force:true});}
