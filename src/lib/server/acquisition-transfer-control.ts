import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withManifestLock } from './manifest-lock';

type Operation = { id:string; oldId:string; newId:string; phase:'hold'|'commit'|'abort'; createdAt:number; expiresAt:number; oldStatus:string };
type Ack = { status:'ready'|'committed'|'aborted'|'blocked'; message?:string; at:number };
const safeId = (id:string) => { if(!/^[a-z0-9-]{1,100}$/i.test(id))throw new Error('Invalid transfer identifier');return id; };
const operations = (root:string) => join(root,'control','replacements');
const holdPath = (root:string,id:string) => join(root,'control','hold',safeId(id));
const operationPath = (root:string,id:string) => join(operations(root),`${safeId(id)}.json`);
const ackPath = (root:string,id:string) => join(operations(root),`${safeId(id)}.ack`);
async function read<T>(path:string,fallback:T):Promise<T>{try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return fallback;throw error;}}
async function atomic(path:string,value:unknown){const temp=`${path}.${randomUUID()}.tmp`;await writeFile(temp,JSON.stringify(value),{mode:0o600});await rename(temp,path);}
export function transferIsHeld(root:string,id:string){return existsSync(holdPath(root,id));}
async function release(root:string,op:Operation){for(const id of [op.oldId,op.newId])if((await read(holdPath(root,id),{operation:''})).operation===op.id)await rm(holdPath(root,id),{force:true});}

/** The runner owns state.json. The web process requests a handoff and waits for a durable acknowledgement. */
export async function beginTransferReplacement(root:string,oldId:string,newId:string){
  safeId(oldId);safeId(newId);if(oldId===newId)throw new Error('Replacement needs a new transfer identifier');
  return withManifestLock(root,async()=>{
    const manifest=await read<any>(join(root,'manifest.json'),{items:[]});
    const state=await read<any>(join(root,'state.json'),{items:{}});
    if(!manifest.items.some((item:any)=>item.id===oldId))throw new Error('Original transfer no longer exists');
    const status=state.items[oldId]?.status||'pending';
    if(['completed','organizing'].includes(status)||state.items[oldId]?.importStartedAt)throw new Error('This transfer is already importing or complete; it cannot be replaced in flight');
    for(const id of [oldId,newId])if(transferIsHeld(root,id))throw new Error('A transfer handoff is already in progress');
    await mkdir(operations(root),{recursive:true});await mkdir(join(root,'control','hold'),{recursive:true});
    const op:Operation={id:randomUUID(),oldId,newId,phase:'hold',createdAt:Date.now(),expiresAt:Date.now()+600_000,oldStatus:status};
    await atomic(operationPath(root,op.id),op);
    for(const id of [oldId,newId])await atomic(holdPath(root,id),{operation:op.id});
    return op.id;
  });
}
export async function requestTransferReplacementPhase(root:string,id:string,phase:'commit'|'abort'){
  return withManifestLock(root,async()=>{
  const op=await read<Operation|null>(operationPath(root,id),null);if(!op)throw new Error('Transfer handoff is missing');
  const ack=await read<Ack|null>(ackPath(root,id),null);if(ack?.status==='committed')return;
  await atomic(operationPath(root,id),{...op,phase});
  });
}
export async function waitForTransferReplacement(root:string,id:string,status:'ready'|'committed'|'aborted',signal?:AbortSignal,timeoutMs=60_000){
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){
    signal?.throwIfAborted();const ack=await read<Ack|null>(ackPath(root,id),null);
    if(ack?.status===status||ack?.status==='committed')return ack;
    if(ack?.status==='blocked'||ack?.status==='aborted'&&status!=='aborted')throw new Error(ack.message||`Transfer handoff ${ack.status}`);
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  throw new Error('The download runner did not acknowledge the transfer handoff; no files were deleted');
}

export type TransferControlRuntime={
  root:string; items:Array<{id:string}>; states:Record<string,{status?:string;importStartedAt?:string}>; running:Set<string>;
  signalDownload:(id:string)=>boolean;
  updateState:(id:string,values:Record<string,string|null>)=>Promise<void>;
};
const signalled = new Set<string>();
async function reconcileTransferReplacementsLocked(runtime:TransferControlRuntime){
  const {root,items,states,running,updateState}=runtime;
  const names=await readdir(operations(root)).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;});
  for(const name of names.filter(name=>name.endsWith('.json'))){
    const op=await read<Operation|null>(join(operations(root),name),null);if(!op)continue;
    safeId(op.id);safeId(op.oldId);safeId(op.newId);
    const ack=await read<Ack|null>(ackPath(root,op.id),null);
    if(ack&&['committed','aborted','blocked'].includes(ack.status)){await release(root,op);continue;}
    const writeAck=async(status:Ack['status'],message?:string)=>atomic(ackPath(root,op.id),{status,message,at:Date.now()});
    const holds=await Promise.all([op.oldId,op.newId].map(id=>read<any>(holdPath(root,id),null)));
    if(holds.some(hold=>hold&&hold.operation!==op.id)){
      if(holds[1]?.operation===op.id&&items.some(item=>item.id===op.newId))await updateState(op.newId,{status:'failed',replacementAborted:'true',error:'An overlapping transfer operation superseded this handoff; partial data retained'});
      await writeAck('blocked','Another durable transfer operation owns this source');await release(root,op);continue;
    }
    const oldStatus=states[op.oldId]?.status||'pending';
    if(['completed','organizing'].includes(oldStatus)||states[op.oldId]?.importStartedAt){
      if(items.some(item=>item.id===op.newId))await updateState(op.newId,{status:'failed',error:'Replacement blocked because original transfer reached import; partial data retained'});
      await writeAck('blocked','The original transfer reached import before it could be held');await release(root,op);continue;
    }
    for(const id of [op.oldId,op.newId]){
      await mkdir(join(root,'control','hold'),{recursive:true});
      if(!transferIsHeld(root,id))await atomic(holdPath(root,id),{operation:op.id});
    }
    if(op.phase==='abort'||Date.now()>op.expiresAt){
      if(items.some(item=>item.id===op.newId))await updateState(op.newId,{status:'failed',replacementAborted:'true',error:'Replacement handoff was interrupted; use replace_source to retry its retained data safely'});
      if(!running.has(op.oldId))await updateState(op.oldId,{status:op.oldStatus==='failed'?'failed':'pending',operationHold:null});
      else if(signalled.has(op.id)){await mkdir(join(root,'control','preempt'),{recursive:true});await writeFile(join(root,'control','preempt',op.oldId),'handoff aborted');}
      await writeAck('aborted','Replacement cancelled; original transfer and all partial data were preserved');await release(root,op);continue;
    }
    if(running.has(op.oldId)){
      if(!signalled.has(op.id)&&runtime.signalDownload(op.oldId))signalled.add(op.id);
      continue; // processItem checks the hold before verification/import and returns.
    }
    if(op.phase==='commit'){
      if(!items.some(item=>item.id===op.newId))continue;
      if(running.has(op.newId))throw new Error('A held replacement unexpectedly started');
      await updateState(op.oldId,{status:'failed',error:`Superseded by ${op.newId}; partial download retained`,replacementQueueId:op.newId,operationHold:null});
      await updateState(op.newId,{status:'pending',error:null,failedAt:null,replacementAborted:null});
      await writeAck('committed');await release(root,op);continue;
    }
    if(ack?.status!=='ready'){
      await updateState(op.oldId,{status:op.oldStatus==='failed'?'failed':'pending',operationHold:op.id});
      await writeAck('ready');
    }
  }
}

/** The same lock protects command publication, the import boundary and final queue snapshots. */
async function currentRuntime(runtime:TransferControlRuntime){
  const manifest=await read<any>(join(runtime.root,'manifest.json'),{items:[]});
  const state=await read<any>(join(runtime.root,'state.json'),{items:{}});
  return {...runtime,items:manifest.items,states:state.items||{}};
}
export async function reconcileTransferReplacements(runtime:TransferControlRuntime){
  return withManifestLock(runtime.root,async()=>reconcileTransferReplacementsLocked(await currentRuntime(runtime)));
}

type DownloadAction='pause'|'resume'|'retry'|'cancel';
type DownloadCommand={id:string;queueId:string;action:DownloadAction;reason:string;createdAt:number;sequence:number;previousHoldOperation?:string;resumeImport?:boolean};
const commandPath=(root:string,id:string)=>join(root,'control','downloads',`${safeId(id)}.json`);
const commandAckPath=(root:string,id:string)=>join(root,'control','downloads',`${safeId(id)}.ack`);
export async function requestDownloadControl(root:string,queueId:string,action:DownloadAction,reason:string,idempotencyKey?:string){
  safeId(queueId);if(!['pause','resume','retry','cancel'].includes(action)||reason.trim().length<3)throw new Error('Provide a valid download action and reason');
  const id=idempotencyKey?`command-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0,40)}`:randomUUID();
  return withManifestLock(root,async()=>{
    const replay=await read<DownloadCommand|null>(commandPath(root,id),null);
    if(replay){if(replay.queueId!==queueId||replay.action!==action||replay.reason!==reason.slice(0,600))throw new Error('A download command identity was reused with different arguments');return id;}
    const manifest=await read<any>(join(root,'manifest.json'),{items:[]});
    const state=await read<any>(join(root,'state.json'),{items:{}});
    if(!manifest.items.some((item:any)=>item.id===queueId))throw new Error('Download not found');
    const resumingImport=action==='retry'&&state.items[queueId]?.status==='failed';
    if(['completed','organizing'].includes(state.items[queueId]?.status)||state.items[queueId]?.importStartedAt&&!resumingImport)throw new Error('An importing or completed item cannot be controlled as an active transfer; failed same-source imports may be retried');
    const hold=await read<any>(holdPath(root,queueId),null);
    if(hold&&hold.kind!=='operator-pause')throw new Error('A transfer handoff or command is already in progress');
    if(action==='resume'&&!hold)throw new Error('This download is not paused');
    if(action==='retry'&&state.items[queueId]?.status!=='failed')throw new Error('Retry applies to failed or cancelled downloads');
    if(action==='retry'&&state.items[queueId]?.replacementQueueId)throw new Error('This source was superseded; manage its replacement instead');
    if(action==='retry'&&state.items[queueId]?.replacementAborted==='true')throw new Error('Retry this interrupted handoff with replace_source so the original cannot download concurrently');
    await mkdir(join(root,'control','downloads'),{recursive:true});await mkdir(join(root,'control','hold'),{recursive:true});
    const sequencePath=join(root,'control','downloads','sequence');
    const sequence=(await read<number>(sequencePath,0))+1;await atomic(sequencePath,sequence);
    const command:DownloadCommand={id,queueId,action,reason:reason.slice(0,600),createdAt:Date.now(),sequence,previousHoldOperation:hold?.operation,resumeImport:Boolean(resumingImport&&state.items[queueId]?.importStartedAt)};
    await atomic(commandPath(root,command.id),command);
    await atomic(holdPath(root,queueId),{operation:command.id,kind:'operator-command'});
    return command.id;
  });
}
export async function waitForDownloadControl(root:string,id:string,signal?:AbortSignal,timeoutMs=60_000){
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){signal?.throwIfAborted();const ack=await read<any>(commandAckPath(root,id),null);if(ack){if(ack.error)throw new Error(ack.error);return ack;}await new Promise(resolve=>setTimeout(resolve,200));}
  throw new Error('The runner has not acknowledged the command yet; it remains durable and no partial data was deleted');
}
async function reconcileDownloadControlsLocked(runtime:TransferControlRuntime){
  const {root,running,updateState}=runtime;
  const names=await readdir(join(root,'control','downloads')).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;});
  for(const name of names.filter(name=>name.endsWith('.json'))){
    const command=await read<DownloadCommand|null>(join(root,'control','downloads',name),null);if(!command)continue;
    const {id,queueId,action}=command;safeId(id);safeId(queueId);
    const states=(await read<any>(join(root,'state.json'),{items:{}})).items||{};
    let hold=await read<any>(holdPath(root,queueId),null);
    const priorAck=await read<any>(commandAckPath(root,command.id),null);
    if(priorAck){
      // Recover an old-version/crash window that left a terminal command hold behind its ack.
      if(hold?.operation===id&&hold.kind==='operator-command'){
        if(action==='pause'&&!priorAck.error)await atomic(holdPath(root,queueId),{operation:id,kind:'operator-pause'});
        else await rm(holdPath(root,queueId),{force:true});
      }
      continue;
    }
    const acknowledge=()=>atomic(commandAckPath(root,id),{queueId,action,applied:true,partialDataPreserved:true,at:Date.now()});
    if(states[queueId]?.lastControlId===id){
      if(hold?.operation===id){if(action==='pause')await atomic(holdPath(root,queueId),{operation:id,kind:'operator-pause'});else await rm(holdPath(root,queueId),{force:true});}
      await acknowledge();continue;
    }
    if(Number(states[queueId]?.lastControlSequence||0)>(command.sequence||0)){
      if(hold?.operation===id)await rm(holdPath(root,queueId),{force:true});
      await atomic(commandAckPath(root,id),{error:'A newer download command has already been applied',at:Date.now()});continue;
    }
    const resumingImport=action==='retry'&&(states[queueId]?.status==='failed'||command.resumeImport);
    if(['completed','organizing'].includes(states[queueId]?.status||'')||states[queueId]?.importStartedAt&&!resumingImport){
      if(hold?.operation===id)await rm(holdPath(root,queueId),{force:true});
      await atomic(commandAckPath(root,id),{error:'Download reached import or completion before this command',at:Date.now()});continue;
    }
    if(action==='pause'||action==='cancel'){
      if(hold&&hold.operation!==id&&(hold.kind!=='operator-pause'||hold.operation!==command.previousHoldOperation)){
        await atomic(commandAckPath(root,id),{error:'A later transfer operation superseded this command',at:Date.now()});continue;
      }
      if(!hold)await atomic(holdPath(root,queueId),{operation:id,kind:'operator-command'});
      if(running.has(queueId)){if(!signalled.has(id)&&runtime.signalDownload(queueId))signalled.add(id);continue;}
      if(action==='pause'){
        await updateState(queueId,{status:'pending',pausedAt:new Date().toISOString(),controlReason:command.reason,error:null,lastControlId:id,lastControlSequence:String(command.sequence||0)});
        await atomic(holdPath(root,queueId),{operation:id,kind:'operator-pause'});
      }else{
        await updateState(queueId,{status:'failed',cancelledAt:new Date().toISOString(),error:`Cancelled: ${command.reason}; partial data retained`,lastControlId:id,lastControlSequence:String(command.sequence||0)});
        await rm(holdPath(root,queueId),{force:true});
      }
    }else{
      // Publication may have crashed between command creation and claiming an existing paused hold.
      if(hold&&hold.operation!==id&&(hold.kind!=='operator-pause'||hold.operation!==command.previousHoldOperation)){
        await atomic(commandAckPath(root,id),{error:'A later pause or transfer operation superseded this command',at:Date.now()});continue;
      }
      if(!hold||hold.operation!==id){await atomic(holdPath(root,queueId),{operation:id,kind:'operator-command'});hold={operation:id,kind:'operator-command'};}
      await updateState(queueId,{status:'pending',pausedAt:null,cancelledAt:null,error:null,failedAt:null,controlReason:command.reason,lastControlId:id,lastControlSequence:String(command.sequence||0)});
      if(hold?.operation===id)await rm(holdPath(root,queueId),{force:true});
    }
    await acknowledge();
  }
}
export async function reconcileDownloadControls(runtime:TransferControlRuntime){
  return withManifestLock(runtime.root,async()=>reconcileDownloadControlsLocked(await currentRuntime(runtime)));
}
