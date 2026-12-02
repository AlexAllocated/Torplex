import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { buildStatus, enqueueIngestSource, prepareIngestProbeSource, root } from './batch';
import { runSourceProbe } from './acquisition-source-probe';
import { beginTransferReplacement, requestTransferReplacementPhase, waitForTransferReplacement, requestDownloadControl, waitForDownloadControl, transferIsHeld } from './acquisition-transfer-control';
import { withManifestLock } from './manifest-lock';
import { catalogKey } from './ingest-model';
import { mediaFolder, planIngestFiles } from './ingest-files';
import { listIngestRequests, updateIngestRequest } from './ingest-store';
import { assessManifestQuality } from '../search-quality';
import type { AcquisitionToolContext } from './acquisition-tools';
import { assertProbedMediaQuality } from './acquisition-evidence';

type Schema={type?:string|string[];properties?:Record<string,Schema>;required?:string[];additionalProperties?:boolean;items?:Schema;enum?:unknown[];minimum?:number;maximum?:number;maxLength?:number;maxItems?:number};
const text:Schema={type:'string',maxLength:6000};
const object=(properties:Record<string,Schema>):Schema=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const list=(items:Schema,maxItems=500):Schema=>({type:'array',items,maxItems});
const tool=(name:string,description:string,properties:Record<string,Schema>)=>({type:'function' as const,name,description,strict:true,parameters:object(properties)});
export const acquisitionDownloadTools=[
  tool('get_downloads','Read actual transfer status, recent throughput and connected peers/seeders across ALL queues, including legacy downloads. Includes catalog/request context for adopting an existing request before replacement. Empty query returns current and recent transfers.',{query:text}),
  tool('probe_source','Run a bounded actual transfer trial of an inspected candidate in the service VPN. Retains downloaded pieces for queue_source or replace_source. Select actual media file indexes. Reports observed throughput/peers and partial stream evidence when readable. A short failed trial is inconclusive. Never repeatedly probe a healthy active download.',{candidateId:text,selectedFiles:list({type:'integer',minimum:1,maximum:100000},100),seconds:{type:'integer',minimum:10,maximum:90},maxMiB:{type:'integer',minimum:8,maximum:256}}),
  tool('replace_source','Replace one active, pending or failed transfer with an inspected candidate covering the SAME catalog units. Adopt its request first or research/save the legacy work. Pauses the old transfer gracefully, retains old partial data, reuses candidate trial bytes, and preserves import associations. Requires explicit file mappings for ambiguous filenames.',{queueId:text,candidateId:text,reason:text,mappings:list(object({fileIndex:{type:'integer',minimum:1,maximum:100000},unitKeys:list(text,100)}))}),
  tool('control_download','Pause, resume, retry a failed download, or cancel one queued transfer. Never deletes its partial files. Importing/completed items are protected. Commands are applied by the download runner, not by racing its state file.',{queueId:text,action:{type:'string',enum:['pause','resume','retry','cancel']},reason:text}),
];
async function snapshot(){return {manifest:JSON.parse(await readFile(join(root,'manifest.json'),'utf8').catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return '{"items":[]}';throw error;})),state:JSON.parse(await readFile(join(root,'state.json'),'utf8').catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return '{"items":{}}';throw error;}))};}
const digest=(text:string)=>createHash('sha256').update(text).digest('hex').slice(0,24);
const normalizeSource=(source:string)=>{try{if(source.toLowerCase().startsWith('magnet:'))return new URL(source).searchParams.getAll('xt').find(value=>/^urn:btih:/i.test(value))?.toLowerCase()||source;return source;}catch{return source;}};

export async function executeAcquisitionDownloadTool(name:string,args:any,ctx:AcquisitionToolContext):Promise<{handled:boolean;result?:unknown}>{
  if(!acquisitionDownloadTools.some(tool=>tool.name===name))return {handled:false};
  const {request,journal,signal}=ctx;signal.throwIfAborted();
  if(name==='get_downloads'){
    const [status,requests]=await Promise.all([buildStatus({includeBatchLogTail:false,includeLogs:false,includeSystemTelemetry:false}),listIngestRequests()]);
    const query=args.query.trim().toLowerCase();
    const priority:Record<string,number>={active:0,organizing:1,pending:2,failed:3,completed:4};
    const items=status.items.filter(item=>!query||`${item.title} ${item.id} ${item.payloadName} ${item.destination.path}`.toLowerCase().includes(query)).sort((a,b)=>(priority[a.status]??2)-(priority[b.status]??2));
    const downloads=await Promise.all(items.slice(0,150).map(async item=>{
      const links=requests.flatMap(r=>r.sources.filter(s=>s.queueId===item.id).map(s=>({requestId:r.id,workId:s.workId,unitKeys:s.unitKeys,prompt:r.prompt})));
      const association=item.ingest||links[0]||null;
      const known=association?requests.flatMap(r=>r.works).find(w=>w.id===association.workId):undefined;
      const log=await stat(join(root,'logs',`${item.id}.log`)).catch(()=>null);
      const held=transferIsHeld(root,item.id);
      const hold=held?JSON.parse(await readFile(join(root,'control','hold',item.id),'utf8').catch(()=>'null')):null;
      const controlState=hold?.kind==='operator-pause'?'paused':held?'handoff-or-command-pending':null;
      return {queueId:item.id,title:item.title,payloadName:item.payloadName,mediaType:item.destination.type,status:controlState==='paused'?'paused':item.status,held,controlState,error:item.error||null,progress:{percent:item.progress.percent,downloadedBytes:item.progress.downloadedBytes,totalBytes:item.totalBytes,bytesPerSecond:['active','organizing'].includes(item.status)?item.progress.rateBytesPerSecond:0,peers:['active','organizing'].includes(item.status)?item.progress.connections:0,seeders:['active','organizing'].includes(item.status)?item.progress.seeders:0,observedAt:log?.mtime.toISOString()||null},association,linkedRequests:links,work:known?{id:known.id,title:known.title,year:known.year,type:known.type,catalogKey:catalogKey(known)}:null,legacy:!item.ingest,canonicalFolder:basename(item.destination.path),selectedFiles:item.selectFiles||[],selectedPaths:item.selectedPaths||[]};
    }));
    return {handled:true,result:{generatedAt:status.generatedAt,downloads,total:items.length,truncated:items.length>150,note:'Rates and peer counts use recent aria2 reports plus recent cached socket observations when available. A held item is excluded from new scheduling; probe_source measures candidate health.'}};
  }
  if(name==='control_download'){
    const toolCallId=(ctx as AcquisitionToolContext&{toolCallId?:string}).toolCallId;
    const id=await requestDownloadControl(root,args.queueId,args.action,args.reason,toolCallId?`${request.id}:${toolCallId}`:undefined);
    await ctx.progress(`Applying ${args.action} to download ${args.queueId}`);
    return {handled:true,result:await waitForDownloadControl(root,id,signal)};
  }
  const candidate=journal.candidates[args.candidateId];if(!candidate)throw new Error('Candidate was not returned by a source search');
  const inspection=journal.inspections[candidate.id];if(!inspection||inspection.error||!inspection.files.length)throw new Error('Inspect a usable file manifest before testing or replacing a source');
  const live=await snapshot();
  if(name==='probe_source'){
    const active=live.manifest.items.find((item:any)=>normalizeSource(item.sourceUrl||item.magnetUri||'')===normalizeSource(candidate.sourceUrl)&&['active','organizing','pending'].includes(live.state.items?.[item.id]?.status||'pending'));
    if(active)return {handled:true,result:{alreadyQueued:true,queueId:active.id,note:'This source is already queued; use get_downloads for measured health instead of fetching duplicate pieces.'}};
    const prepared=await prepareIngestProbeSource(candidate.sourceUrl,signal);
    if(JSON.stringify(prepared.metadata.files)!==JSON.stringify(inspection.files))throw new Error('Torrent files changed after inspection; inspect the source again');
    await ctx.progress(`Testing real transfer health: ${candidate.name} (at most ${args.seconds} seconds plus graceful shutdown)`);
    const result={candidateId:candidate.id,...await runSourceProbe({root,...prepared,files:inspection.files,payloadName:inspection.payloadName,selectedFiles:args.selectedFiles,seconds:args.seconds,maxMiB:args.maxMiB,signal})};
    const probeJournal=journal as typeof journal&{probes?:Record<string,unknown>};
    probeJournal.probes||={};probeJournal.probes[candidate.id]=result;
    return {handled:true,result};
  }
  if(args.reason.trim().length<8)throw new Error('Explain why the replacement matches the work and is preferable');
  const old=live.manifest.items.find((item:any)=>item.id===args.queueId);if(!old)throw new Error('Original download no longer exists');
  // Replay may happen after the replacement has already imported successfully. Check durable identity first.
  const committedId=live.state.items?.[old.id]?.replacementQueueId;
  const committedItem=committedId&&live.manifest.items.find((item:any)=>item.id===committedId);
  if(committedItem&&normalizeSource(committedItem.sourceUrl||committedItem.magnetUri||'')===normalizeSource(candidate.sourceUrl))return {handled:true,result:{replaced:true,alreadyApplied:true,queueId:committedItem.id,previousQueueId:old.id,unitKeys:committedItem.ingest?.unitKeys||[],association:committedItem.ingest}};
  if(['completed','organizing'].includes(live.state.items?.[old.id]?.status))throw new Error('Cannot replace a completed or importing transfer');
  if(normalizeSource(old.sourceUrl||old.magnetUri||'')===normalizeSource(candidate.sourceUrl))throw new Error('This is already the current source; use retry or resume instead');
  const work=request.works.find(work=>work.id===candidate.workId);if(!work)throw new Error('Adopt or save the matching catalog work before replacing its transfer');
  if(old.destination.type!==work.type)throw new Error('Replacement media type differs from the original transfer');
  const oldLink=request.sources.find(source=>source.queueId===old.id);
  if(old.ingest?.catalogKey&&old.ingest.catalogKey!==catalogKey(work))throw new Error('Replacement belongs to a different catalog work');
  if(!old.ingest&&!oldLink&&basename(old.destination.path)!==mediaFolder(work))throw new Error('Legacy destination does not match the saved canonical work; automatic handoff is unsafe');
  const unitKeys:string[]=old.ingest?.unitKeys||oldLink?.unitKeys||(work.type==='movie'?['movie']:[]);
  if(!unitKeys.length||unitKeys.some(key=>!work.units.some(unit=>unit.key===key)))throw new Error('The original transfer has no unambiguous saved episode scope; adopt its manifest first');
  if(work.units.some(unit=>unitKeys.includes(unit.key)&&unit.status==='complete'))throw new Error('This transfer includes already completed media; replace only an unfinished scoped transfer');
  const plan=planIngestFiles({...work,units:work.units.filter(unit=>unitKeys.includes(unit.key)).map(unit=>({...unit,status:'missing' as const}))},inspection,{titleAccepted:true,mappings:args.mappings});
  if(plan.unitKeys.length!==unitKeys.length||unitKeys.some(key=>!plan.unitKeys.includes(key)))throw new Error('Replacement must cover every unit of the original transfer');
  const quality=assessManifestQuality(request.qualityProfile,inspection,{selectedFiles:plan.selectedFiles,sourceName:candidate.name});
  if(quality.status==='incompatible')throw new Error('Selected replacement files conflict with playback preferences');
  assertProbedMediaQuality(request.qualityProfile,journal.probes?.[candidate.id],inspection.files,plan.selectedFiles);
  const prepared=await prepareIngestProbeSource(candidate.sourceUrl,signal);
  if(JSON.stringify(prepared.metadata.files)!==JSON.stringify(inspection.files))throw new Error('Torrent files changed after inspection; inspect again');
  const id=`replace-${digest(`${old.id}:${prepared.fingerprint}:${plan.unitKeys.join(',')}`)}`;
  const already=live.manifest.items.find((item:any)=>item.id===id);
  if(already&&live.state.items?.[old.id]?.replacementQueueId===id)return {handled:true,result:{replaced:true,alreadyApplied:true,queueId:id,previousQueueId:old.id,unitKeys}};
  if(already&&!(live.state.items?.[id]?.status==='failed'&&live.state.items[id]?.replacementAborted==='true'))throw new Error('A previous replacement attempt exists; inspect its status before changing it');
  await ctx.progress(`Holding ${old.title} while preparing a verified source handoff`);
  const operation=await beginTransferReplacement(root,old.id,id);let committed=false;
  try{
    await waitForTransferReplacement(root,operation,'ready',signal);
    const item=await enqueueIngestSource({id,requestId:old.ingest?.requestId||request.id,workId:old.ingest?.workId||work.id,catalogKey:catalogKey(work),title:old.title,mediaType:work.type,sourceUrl:candidate.sourceUrl,destinationPath:old.destination.path,unitKeys:plan.unitKeys,approvedAt:old.rightsAttestedAt||request.approvedAt,selectedFiles:plan.selectedFiles,routes:plan.routes,expectedTorrentFingerprint:prepared.fingerprint},signal);
    if(!request.sources.some(source=>source.queueId===id))request.sources.push({queueId:id,workId:work.id,sourceUrl:candidate.sourceUrl,unitKeys:plan.unitKeys,addedAt:new Date().toISOString()});
    for(const unit of work.units)if(plan.unitKeys.includes(unit.key)){unit.status='queued';delete unit.unresolvedReason;}
    // A fallback can finish while new user steering starts an AI turn. Merge only transfer associations,
    // never overwrite that newer agent/conversation/quality state with the caller's old snapshot.
    const saved=await updateIngestRequest(request.id,current=>{
      const currentWork=current.works.find(entry=>catalogKey(entry)===catalogKey(work));
      if(!currentWork)throw new Error('The saved catalog work changed during the source handoff');
      if(!current.sources.some(source=>source.queueId===id))current.sources.push({queueId:id,workId:currentWork.id,sourceUrl:candidate.sourceUrl,unitKeys:plan.unitKeys,addedAt:new Date().toISOString()});
      for(const unit of currentWork.units)if(plan.unitKeys.includes(unit.key)&&unit.status!=='complete'){unit.status='queued';delete unit.unresolvedReason;}
    });
    request.agent=saved.agent;request.status=saved.status;
    await withManifestLock(root,async()=>{
      const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
      const index=manifest.items.findIndex((entry:any)=>entry.id===old.id);const replacement=manifest.items.find((entry:any)=>entry.id===id);
      if(index<0||!replacement)throw new Error('A handoff queue entry disappeared; original and replacement must both remain present');
      manifest.items=manifest.items.filter((entry:any)=>entry.id!==id);manifest.items.splice(Math.max(0,index),0,replacement);
      const temp=join(root,`manifest.${randomUUID()}.tmp`);await writeFile(temp,JSON.stringify(manifest,null,2));await rename(temp,join(root,'manifest.json'));
    });
    signal.throwIfAborted();await requestTransferReplacementPhase(root,operation,'commit');committed=true;
    await waitForTransferReplacement(root,operation,'committed',signal);
    return {handled:true,result:{replaced:true,queueId:item.id,previousQueueId:old.id,unitKeys:plan.unitKeys,oldPartialPreserved:true,association:item.ingest,note:'The runner has switched to the new source. Old pieces were retained separately; only identical-source probe pieces were reused.'}};
  }catch(error){
    if(!committed){await requestTransferReplacementPhase(root,operation,'abort');await waitForTransferReplacement(root,operation,'aborted',undefined,10_000).catch(()=>{});}
    throw error;
  }
}
