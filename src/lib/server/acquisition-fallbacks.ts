import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { executeAcquisitionDownloadTool } from './acquisition-download-tools';
import { assertProbedMediaQuality } from './acquisition-evidence';
import { loadAgentJournal } from './acquisition-journal';
import { appendConversationMessage, loadConversation } from './conversation-store';
import { ingestProgress, listIngestRequests, updateIngestRequest } from './ingest-store';
import { catalogKey, type IngestRequest } from './ingest-model';
import { planIngestFiles, type IngestFile } from './ingest-files';
import { withManifestLock } from './manifest-lock';
import { assessManifestQuality } from '../search-quality';
import type { AcquisitionToolContext } from './acquisition-tools';
import type { AgentJournal } from './acquisition-agent-model';
import type { ProbeResult } from './acquisition-source-probe';
import type { SearchCandidate } from './torrent-search';

type Schema = { type:string; properties?:Record<string,Schema>; required?:string[]; additionalProperties?:boolean; items?:Schema; minimum?:number; maximum?:number; maxLength?:number; maxItems?:number };
const text:Schema={type:'string',maxLength:6000};
const object=(properties:Record<string,Schema>):Schema=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const list=(items:Schema,maxItems:number):Schema=>({type:'array',items,maxItems});
export const acquisitionFallbackTools=[{
  type:'function' as const, name:'register_fallbacks', strict:true,
  description:'Approve ranked, already inspected and successfully tested fallback sources for one queued catalog scope. Each must cover every original unit. Background code can switch to these saved alternatives after failure, 10 minutes stalled, or 10 minutes below 16 KiB/s with an alternative measured at least 5 times faster and 128 KiB/s. No future AI calls or searches; each alternative is attempted at most once, and partial data is retained.',
  parameters:object({queueId:text,candidates:list(object({candidateId:text,mappings:list(object({fileIndex:{type:'integer',minimum:1,maximum:100000},unitKeys:list(text,100)}),500)}),8),reason:text}),
}];

type Mapping={fileIndex:number;unitKeys:string[]};
type SavedCandidate={candidate:SearchCandidate;inspection:{payloadName:string;files:IngestFile[]};probe:ProbeResult;mappings:Mapping[];selectedFiles:number[];unitKeys:string[]};
type Sample={at:number;observedAt:number;bytes:number;rate:number};
type Attempt={id:string;fingerprint:string;candidateId:string;oldQueueId:string;newQueueId:string;startedAt:number;finishedAt?:number;status:'dispatching'|'committed'|'failed'|'interrupted';reason:string;error?:string};
export type ApprovedFallbackPlan={
  id:string;requestId:string;workId:string;catalogKey:string;originalQueueId:string;activeQueueId:string;unitKeys:string[];
  registeredAt:string;reason:string;candidates:SavedCandidate[];samples:Sample[];attempts:Attempt[];
  status:'monitoring'|'waiting'|'switching'|'complete'|'exhausted'|'disabled';message:string;
};
type Store={version:1;plans:ApprovedFallbackPlan[]};
type Download={queueId:string;status:string;held?:boolean;controlState?:string|null;error?:string|null;progress?:{downloadedBytes:number;bytesPerSecond:number;observedAt:string|null};association?:{requestId:string;workId:string;catalogKey?:string;unitKeys:string[]}|null;work?:{id:string;catalogKey:string}|null};
export type FallbackDependencies={execute?:typeof executeAcquisitionDownloadTool;now?:()=>number};
const base=()=>process.env.BATCH_DIR||'/media/plex/.downloads/torrent-batch';
const directory=()=>join(base(),'approved-fallbacks');
const path=(id:string)=>{if(!/^ingest-[a-z0-9-]+$/i.test(id))throw new Error('Invalid request identifier');return join(directory(),`${id}.json`);};
const digest=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,24);
const sourceIdentity=(source:string)=>{try{return source.toLowerCase().startsWith('magnet:')?new URL(source).searchParams.getAll('xt').find(value=>/^urn:btih:/i.test(value))?.toLowerCase()||source:source;}catch{return source;}};
const thresholdMs=10*60_000;
const slowRate=16*1024;
const minimumAlternativeRate=128*1024;
const video=/\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i;
async function read<T>(file:string,fallback:T):Promise<T>{try{return JSON.parse(await readFile(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return fallback;throw error;}}
async function load(id:string){return read<Store>(path(id),{version:1,plans:[]});}
async function change<T>(id:string,fn:(store:Store)=>T|Promise<T>):Promise<T>{
  return withManifestLock(directory(),async()=>{
    const store=await load(id);const result=await fn(store);const dest=path(id);const temporary=`${dest}.${randomUUID()}.tmp`;
    await mkdir(directory(),{recursive:true});await writeFile(temporary,JSON.stringify(store),{mode:0o600});await rename(temporary,dest);return structuredClone(result);
  });
}
async function queueSnapshot(){return {manifest:await read<any>(join(base(),'manifest.json'),{items:[]}),state:await read<any>(join(base(),'state.json'),{items:{}})};}
const sameKeys=(a:string[],b:string[])=>a.length===b.length&&new Set(a).size===a.length&&a.every(key=>b.includes(key));
function protectedTransfer(download:Download|undefined,state:any){
  return !download||download.held||Boolean(download.controlState)||['paused','cancelled','completed','organizing'].includes(download.status)
    ||['paused','cancelled','completed','organizing'].includes(state?.status)
    ||Boolean(state?.cancelledAt||state?.pausedAt||state?.importStartedAt||state?.replacementQueueId||state?.replacementAborted==='true'||state?.replacementAborted===true)
    ||/^(?:cancelled|canceled|superseded)\b/i.test(download.error||state?.error||'');
}
function verifyCandidate(request:IngestRequest,workId:string,unitKeys:string[],saved:SavedCandidate){
  const work=request.works.find(work=>work.id===workId);if(!work||saved.candidate.workId!==work.id)throw new Error('Fallback belongs to a different catalog work');
  if(unitKeys.some(key=>!work.units.some(unit=>unit.key===key)))throw new Error('Fallback scope no longer matches the saved catalog');
  const plan=planIngestFiles({...work,units:work.units.filter(unit=>unitKeys.includes(unit.key)).map(unit=>({...unit,status:'missing' as const}))},saved.inspection,{titleAccepted:true,mappings:saved.mappings});
  if(!sameKeys(unitKeys,plan.unitKeys))throw new Error('Every fallback must cover every unit of the original transfer');
  const quality=assessManifestQuality(request.qualityProfile,saved.inspection,{selectedFiles:plan.selectedFiles,sourceName:saved.candidate.name});
  if(quality.status==='incompatible')throw new Error('Fallback files conflict with playback preferences');
  const probe=saved.probe;
  if(!probe||!Number.isFinite(probe.newBytes)||probe.newBytes<=0||!Number.isFinite(probe.averageBytesPerSecond)||probe.averageBytesPerSecond<=0
    ||!probe.gracefulStop||!['completed','deadline','byte-limit'].includes(probe.stoppedBecause)
    ||!Number.isFinite(probe.elapsedSeconds)||probe.elapsedSeconds<=0||probe.elapsedSeconds>120||!/^[a-f0-9]{64}$/.test(probe.fingerprint))throw new Error('Register only a successful bounded transfer probe with new downloaded bytes');
  const selectedVideos=saved.inspection.files.filter(file=>plan.selectedFiles.includes(file.index)&&video.test(file.path)).map(file=>file.index);
  if(!probe.selectedFiles.some(index=>selectedVideos.includes(index))||probe.selectedFiles.some(index=>!plan.selectedFiles.includes(index)))throw new Error('The successful probe must test media selected for this exact fallback scope');
  assertProbedMediaQuality(request.qualityProfile,probe,saved.inspection.files,plan.selectedFiles);
  return plan;
}
async function downloads(ctx:AcquisitionToolContext,execute:typeof executeAcquisitionDownloadTool,query=''){
  const output=await execute('get_downloads',{query},ctx);if(!output.handled||!Array.isArray((output.result as any)?.downloads))throw new Error('Download telemetry is unavailable');
  return (output.result as {downloads:Download[]}).downloads;
}

export async function executeAcquisitionFallbackTool(name:string,args:any,ctx:AcquisitionToolContext,deps:FallbackDependencies={}):Promise<{handled:boolean;result?:unknown}>{
  if(name!=='register_fallbacks')return {handled:false};
  ctx.signal.throwIfAborted();
  if(typeof args.queueId!=='string'||!args.queueId||typeof args.reason!=='string'||args.reason.trim().length<8||!Array.isArray(args.candidates)||!args.candidates.length||args.candidates.length>8)throw new Error('Provide a queued transfer, a reason, and 1–8 tested alternatives');
  const transfer=(await downloads(ctx,deps.execute||executeAcquisitionDownloadTool,args.queueId)).find(item=>item.queueId===args.queueId);
  const raw=await queueSnapshot();const queueItem=raw.manifest.items.find((item:any)=>item.id===args.queueId);
  if(!queueItem||protectedTransfer(transfer,raw.state.items?.[args.queueId]))throw new Error('This transfer is paused, cancelled, superseded, importing, complete, or unavailable');
  const link=ctx.request.sources.find(source=>source.queueId===args.queueId);
  const association=queueItem.ingest||transfer?.association;
  const workId=link?.workId||association?.workId;
  const work=ctx.request.works.find(work=>work.id===workId);
  const unitKeys:string[]=association?.unitKeys||link?.unitKeys||[];
  if(!work||!unitKeys.length||association?.catalogKey&&association.catalogKey!==catalogKey(work)
    ||!link&&association?.requestId!==ctx.request.id)throw new Error('Adopt the matching catalog request and its exact transfer scope before registering fallbacks');
  const candidates:SavedCandidate[]=args.candidates.map((entry:any)=>{
    if(!entry||typeof entry.candidateId!=='string'||!Array.isArray(entry.mappings)||entry.mappings.length>500
      ||entry.mappings.some((mapping:any)=>!Number.isInteger(mapping?.fileIndex)||mapping.fileIndex<1||!Array.isArray(mapping.unitKeys)||!mapping.unitKeys.length||mapping.unitKeys.some((key:any)=>typeof key!=='string'))
      ||new Set(entry.mappings.map((mapping:any)=>mapping.fileIndex)).size!==entry.mappings.length)throw new Error('Provide valid, unambiguous file mappings for each fallback');
    const candidate=ctx.journal.candidates[entry.candidateId];const inspection=ctx.journal.inspections[entry.candidateId];const probe=ctx.journal.probes?.[entry.candidateId];
    if(!candidate||!inspection||inspection.error||!probe||!Array.isArray(entry.mappings))throw new Error('Each fallback needs a saved candidate, usable inspection, probe, and file mappings');
    if(sourceIdentity(candidate.sourceUrl)===sourceIdentity(queueItem.sourceUrl||queueItem.magnetUri||''))throw new Error('The current torrent cannot be its own fallback');
    const saved:SavedCandidate={candidate:structuredClone(candidate),inspection:structuredClone(inspection),probe:structuredClone(probe),mappings:structuredClone(entry.mappings),selectedFiles:[],unitKeys:[]};
    const plan=verifyCandidate(ctx.request,work.id,unitKeys,saved);saved.selectedFiles=plan.selectedFiles;saved.unitKeys=plan.unitKeys;
    return saved;
  });
  if(new Set(candidates.map(candidate=>candidate.probe.fingerprint)).size!==candidates.length)throw new Error('Fallbacks must be distinct torrent sources');
  const now=(deps.now||Date.now)();
  const plan=await change(ctx.request.id,store=>{
    let plan=store.plans.find(plan=>plan.activeQueueId===args.queueId||plan.originalQueueId===args.queueId);
    if(plan&&(plan.catalogKey!==catalogKey(work)||!sameKeys(plan.unitKeys,unitKeys)))throw new Error('The saved fallback scope cannot be changed');
    if(!plan){plan={id:args.queueId,requestId:ctx.request.id,workId:work.id,catalogKey:catalogKey(work),originalQueueId:args.queueId,activeQueueId:args.queueId,unitKeys:[...unitKeys],registeredAt:new Date(now).toISOString(),reason:args.reason,candidates:[],samples:[],attempts:[],status:'monitoring',message:'Watching the approved transfer; no background AI calls'};store.plans.push(plan);}
    // Registration is replayable, but a used fingerprint never receives another attempt.
    const incoming=new Set(candidates.map(candidate=>candidate.probe.fingerprint));
    plan.candidates=[...candidates,...plan.candidates.filter(candidate=>!incoming.has(candidate.probe.fingerprint))].slice(0,8);
    plan.reason=args.reason;plan.registeredAt=new Date(now).toISOString();
    if(plan.status==='exhausted'){plan.status='monitoring';plan.message='Monitoring the newly approved alternatives';}
    return plan;
  });
  return {handled:true,result:{registered:true,planId:plan.id,queueId:plan.activeQueueId,candidates:plan.candidates.map(candidate=>({candidateId:candidate.candidate.id,measuredBytesPerSecond:candidate.probe.averageBytesPerSecond,alreadyAttempted:plan.attempts.some(attempt=>attempt.fingerprint===candidate.probe.fingerprint)})),policy:{failure:'immediate unless user-controlled or superseded',stalledSeconds:600,slowBytesPerSecond:slowRate,slowSeconds:600,alternativeMinimumBytesPerSecond:minimumAlternativeRate,alternativeSpeedMultiplier:5,modelCalls:0}}};
}

function sample(plan:ApprovedFallbackPlan,download:Download,state:any,now:number){
  if(protectedTransfer(download,state)||!['active','failed'].includes(download.status)||state?.status&&!['active','failed'].includes(state.status)){
    plan.samples=[];plan.status=download.status==='completed'?'complete':'waiting';plan.message='Transfer is inactive or controlled by the user; fallback monitoring is suspended';return;
  }
  if(download.status==='failed')return;
  const progress=download.progress;const observedAt=Date.parse(progress?.observedAt||'');
  if(!progress||!Number.isFinite(progress.downloadedBytes)||progress.downloadedBytes<0||!Number.isFinite(progress.bytesPerSecond)||progress.bytesPerSecond<0||!Number.isFinite(observedAt)||now-observedAt>120_000||observedAt>now+30_000){plan.samples=[];plan.status='waiting';plan.message='Waiting for fresh, usable transfer telemetry';return;}
  const last=plan.samples.at(-1);
  if(last&&(now<last.at||now-last.at>150_000||progress.downloadedBytes<last.bytes||observedAt<last.observedAt))plan.samples=[];
  if(plan.samples.at(-1)?.observedAt===observedAt)return;
  plan.samples.push({at:now,observedAt,bytes:progress.downloadedBytes,rate:progress.bytesPerSecond});
  // Keep enough continuous observations for a full ten-minute decision window.
  while(plan.samples.length>2&&plan.samples[1].at<=now-thresholdMs)plan.samples.shift();
  plan.samples=plan.samples.slice(-256);plan.status='monitoring';plan.message='Monitoring real progress against the tested alternatives';
}
function trigger(plan:ApprovedFallbackPlan,download:Download,state:any,now:number){
  if(protectedTransfer(download,state)||state?.status&&!['active','failed'].includes(state.status))return null;
  if(download.status==='failed')return {kind:'failed',rate:0,reason:'The active transfer failed'};
  if(download.status!=='active'||plan.samples.length<2)return null;
  const first=plan.samples[0],last=plan.samples.at(-1)!;
  if(last.at-first.at<thresholdMs||now-last.at>120_000)return null;
  if(download.progress?.downloadedBytes!==last.bytes||download.progress.bytesPerSecond>=slowRate)return null;
  const rate=(last.bytes-first.bytes)/((last.at-first.at)/1000);
  if(plan.samples.every(value=>value.bytes===first.bytes))return {kind:'stalled',rate:0,reason:'No downloaded-byte progress for at least ten minutes'};
  if(rate<slowRate&&plan.samples.every(value=>value.rate<slowRate))return {kind:'slow',rate,reason:'Transfer remained below 16 KiB/s for at least ten minutes'};
  return null;
}
async function pendingUser(){
  const conversation=await loadConversation();if(!conversation.requestId)return false;
  const journal=await loadAgentJournal(conversation.requestId);
  return conversation.messages.some(message=>message.role==='user'&&message.status==='pending'&&!journal.consumedMessageIds?.includes(message.id));
}
async function eligibleRequest(request:IngestRequest){
  const requests=await listIngestRequests();const latest=requests.find(item=>item.id===request.id);
  const aiActive=requests.some(item=>!item.supersededBy&&item.status!=='cancelled'&&['pending','running'].includes(item.agent?.status||''));
  return latest&&latest.approvedAt&&!latest.supersededBy&&latest.status!=='cancelled'&&!aiActive&&!await pendingUser()?latest:null;
}
async function resumeReconciliation(requestId:string){
  await updateIngestRequest(requestId,current=>{
    if(['settled','complete'].includes(current.status)&&current.agent?.status==='complete'){
      current.status='working';current.nextAttemptAt=new Date().toISOString();
      current.message='Approved fallback queued; verifying download progress without AI calls';
    }
  });
}
async function operationState(attempt:Attempt){
  const folder=join(base(),'control','replacements');
  const files=await readdir(folder).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;});
  let failed=false;
  for(const file of files.filter(file=>file.endsWith('.json'))){
    const operation=await read<any>(join(folder,file),null);if(operation?.oldId!==attempt.oldQueueId||operation?.newId!==attempt.newQueueId)continue;
    const ack=await read<any>(join(folder,`${operation.id}.ack`),null);
    // An acknowledgement can precede this observer's state snapshot. Wait for
    // matching state evidence instead of declaring an acknowledged commit lost.
    if(!ack||!['aborted','blocked'].includes(ack.status))return 'pending';
    failed=true;
  }
  return failed?'failed':'none';
}
async function reconcileAttempts(plan:ApprovedFallbackPlan,raw:Awaited<ReturnType<typeof queueSnapshot>>,now:number){
  for(const attempt of plan.attempts.filter(attempt=>attempt.status==='dispatching')){
    const old=raw.state.items?.[attempt.oldQueueId];const next=raw.state.items?.[attempt.newQueueId];
    if(old?.replacementQueueId===attempt.newQueueId&&raw.manifest.items.some((item:any)=>item.id===attempt.newQueueId)){
      attempt.status='committed';attempt.finishedAt=now;plan.activeQueueId=attempt.newQueueId;plan.samples=[];plan.status='monitoring';plan.message='Recovered the committed fallback handoff; no repeat attempt';continue;
    }
    if(old?.replacementQueueId&&old.replacementQueueId!==attempt.newQueueId){attempt.status='interrupted';plan.status='disabled';plan.message='The source was replaced outside this fallback plan';continue;}
    const operation=await operationState(attempt);
    if(next?.replacementAborted==='true'||operation==='failed'){attempt.status='failed';attempt.finishedAt=now;plan.status='monitoring';plan.message='The interrupted handoff preserved the original transfer and partial data';continue;}
    if(operation==='none'&&now-attempt.startedAt>thresholdMs){attempt.status='interrupted';attempt.finishedAt=now;plan.status='monitoring';plan.message='An interrupted attempt was not repeated; its partial data remains available';}
  }
}
async function emit(request:IngestRequest,message:string,id:string){
  await ingestProgress(request.id,message).catch(()=>{});
  if(request.conversationId)await appendConversationMessage(request.id,{id,role:'activity',content:message}).catch(()=>{});
}
const running=new Set<string>();

/** Deterministic maintenance only. No model, catalog, search, or new probe calls. */
export async function runApprovedFallbacks(request:IngestRequest,signal:AbortSignal,deps:FallbackDependencies={}){
  const lock=`${base()}:${request.id}`;if(running.has(lock))return {checked:0,switched:0,busy:true};
  running.add(lock);
  try{
    signal.throwIfAborted();let latest=await eligibleRequest(request);if(!latest)return {checked:0,switched:0};
    const stored=await load(request.id);if(!stored.plans.length)return {checked:0,switched:0};
    const execute=deps.execute||executeAcquisitionDownloadTool;const now=deps.now||Date.now;
    const journal=await loadAgentJournal(request.id);
    const context:AcquisitionToolContext={request:latest,journal,signal,progress:message=>emit(latest!,message,`fallback-progress-${request.id}`)};
    const telemetry=await downloads(context,execute);let checked=0;
    for(const saved of stored.plans){
      signal.throwIfAborted();let raw=await queueSnapshot();
      let plan=await change(request.id,async store=>{const plan=store.plans.find(plan=>plan.id===saved.id)!;await reconcileAttempts(plan,raw,now());return plan;});
      if(plan.status==='disabled'||plan.status==='complete'||plan.attempts.some(attempt=>attempt.status==='dispatching'))continue;
      const work=latest.works.find(work=>work.id===plan.workId);
      if(!work||catalogKey(work)!==plan.catalogKey||plan.unitKeys.some(key=>work.units.some(unit=>unit.key===key&&unit.status==='complete')))continue;
      // Also covers a crash between saving a committed fallback and waking the
      // ordinary worker. This wake changes no AI authorization or agent status.
      if(plan.attempts.some(attempt=>attempt.status==='committed')&&['settled','complete'].includes(latest.status))await resumeReconciliation(request.id);
      let download=telemetry.find(item=>item.queueId===plan.activeQueueId);
      if(!download&&['active','failed'].includes(raw.state.items?.[plan.activeQueueId]?.status))download=(await downloads(context,execute,plan.activeQueueId)).find(item=>item.queueId===plan.activeQueueId);
      if(!download)continue;checked++;
      plan=await change(request.id,store=>{const plan=store.plans.find(plan=>plan.id===saved.id)!;sample(plan,download!,raw.state.items?.[plan.activeQueueId],now());return plan;});
      let cause=trigger(plan,download,raw.state.items?.[plan.activeQueueId],now());if(!cause)continue;
      latest=await eligibleRequest(request);if(!latest)return {checked,switched:0};
      // Sampling/registration can outlive a slow telemetry fetch. A transfer that
      // recovered in the meantime must not be replaced using the older snapshot.
      raw=await queueSnapshot();download=(await downloads({...context,request:latest},execute,plan.activeQueueId)).find(item=>item.queueId===plan.activeQueueId);
      if(protectedTransfer(download,raw.state.items?.[plan.activeQueueId])||!download||!['active','failed'].includes(download.status))continue;
      plan=await change(request.id,store=>{const current=store.plans.find(p=>p.id===plan.id)!;sample(current,download!,raw.state.items?.[current.activeQueueId],now());return current;});
      cause=trigger(plan,download,raw.state.items?.[plan.activeQueueId],now());if(!cause)continue;
      let candidate:SavedCandidate|undefined;
      for(const option of plan.candidates){
        if(plan.attempts.some(attempt=>attempt.fingerprint===option.probe.fingerprint))continue;
        if(cause.kind==='slow'&&(option.probe.averageBytesPerSecond<minimumAlternativeRate||option.probe.averageBytesPerSecond<5*cause.rate))continue;
        try{verifyCandidate(latest,plan.workId,plan.unitKeys,option);candidate=option;break;}catch{/* Changed preferences or catalog invalidate this saved option. */}
      }
      if(!candidate){await change(request.id,store=>{const current=store.plans.find(p=>p.id===plan.id)!;current.status='exhausted';current.message='No unused tested fallback currently meets this scope, quality, and speed requirement; no AI work was started';});continue;}
      // Recheck user priority and live controls immediately before claiming this attempt.
      latest=await eligibleRequest(request);if(!latest)return {checked,switched:0};
      const selected=candidate;
      const reason=cause.reason;
      const attempt=await change(request.id,store=>{
        const current=store.plans.find(p=>p.id===plan.id)!;
        if(current.activeQueueId!==plan.activeQueueId||current.status==='disabled'||current.attempts.some(a=>a.status==='dispatching'||a.fingerprint===selected.probe.fingerprint))return null;
        const attempt:Attempt={id:randomUUID(),fingerprint:selected.probe.fingerprint,candidateId:selected.candidate.id,oldQueueId:current.activeQueueId,newQueueId:`replace-${digest(`${current.activeQueueId}:${selected.probe.fingerprint}:${selected.unitKeys.join(',')}`)}`,startedAt:now(),status:'dispatching',reason};
        current.attempts.push(attempt);current.status='switching';current.message=`${reason}; switching to a previously tested source`;return attempt;
      });
      if(!attempt)continue;
      latest=await eligibleRequest(request);
      if(!latest){
        await change(request.id,store=>{const current=store.plans.find(p=>p.id===plan.id)!;const saved=current.attempts.find(a=>a.id===attempt.id)!;saved.status='interrupted';saved.finishedAt=now();saved.error='A newer user message took priority before dispatch; no replacement was started';current.status='waiting';current.message=saved.error;});
        return {checked,switched:0};
      }
      const savedJournal:AgentJournal={...journal,candidates:{...journal.candidates,[selected.candidate.id]:selected.candidate},inspections:{...journal.inspections,[selected.candidate.id]:selected.inspection},probes:{...journal.probes,[selected.candidate.id]:selected.probe}};
      try{
        signal.throwIfAborted();
        const result=await execute('replace_source',{queueId:attempt.oldQueueId,candidateId:selected.candidate.id,mappings:selected.mappings,reason:`Approved deterministic fallback: ${reason}. ${plan.reason}`},{...context,request:latest,journal:savedJournal});
        const applied=result.result as any;
        if(!result.handled||!applied?.replaced||applied.queueId!==attempt.newQueueId)throw new Error('Replacement did not confirm the expected durable handoff');
        await change(request.id,store=>{const current=store.plans.find(p=>p.id===plan.id)!;const saved=current.attempts.find(a=>a.id===attempt.id)!;saved.status='committed';saved.finishedAt=now();current.activeQueueId=applied.queueId;current.samples=[];current.status='monitoring';current.message='Switched to a previously tested fallback; old partial data retained';});
        await resumeReconciliation(request.id);
        await emit(latest,`Switched ${work.title} to its approved tested fallback. Old partial data was retained; no AI call was made.`,`fallback-${attempt.id}`);
        return {checked,switched:1};
      }catch(error){
        const recovered=await change(request.id,async store=>{const current=store.plans.find(p=>p.id===plan.id)!;current.attempts.find(a=>a.id===attempt.id)!.error=error instanceof Error?error.message:String(error);await reconcileAttempts(current,await queueSnapshot(),now());return current.attempts.find(a=>a.id===attempt.id)!.status==='committed';});
        if(recovered)await resumeReconciliation(request.id);
        if(signal.aborted)throw signal.reason;
        return {checked,switched:0,pendingReconciliation:true};
      }
    }
    return {checked,switched:0};
  }finally{running.delete(lock);}
}

export async function getApprovedFallbackStatus(requestId:string){
  const store=await load(requestId);
  return store.plans.map(plan=>({queueId:plan.activeQueueId,originalQueueId:plan.originalQueueId,workId:plan.workId,unitKeys:plan.unitKeys,status:plan.status,message:plan.message,registeredAt:plan.registeredAt,remaining:plan.candidates.filter(candidate=>!plan.attempts.some(attempt=>attempt.fingerprint===candidate.probe.fingerprint)).length,attempts:plan.attempts.map(({candidateId,status,oldQueueId,newQueueId,reason,error,startedAt,finishedAt})=>({candidateId,status,oldQueueId,newQueueId,reason,error,startedAt,finishedAt}))}));
}
