import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { aria2NetworkPolicyArgs } from './aria2-policy';
import { withManifestLock } from './manifest-lock';
import { safeIngestPath, type IngestFile } from './ingest-files';

export type ProbeSample = { downloadedBytes:number; totalBytes:number; bytesPerSecond:number; peers:number; seeders:number };
export type ProbeResult = {
  fingerprint:string; startedAt:string; finishedAt:string; elapsedSeconds:number;
  selectedFiles:number[]; downloadedBytes:number; newBytes:number; averageBytesPerSecond:number;
  peakBytesPerSecond:number; peers:number; seeders:number; samples:number;
  stoppedBecause:'deadline'|'byte-limit'|'completed'|'cancelled'|'error'; exitCode:number|null;
  gracefulStop:boolean; resumeControlPresent:boolean; retained:boolean;
  media:unknown; note:string;
};
const validFingerprint=(value:string)=>{if(!/^[a-f0-9]{64}$/.test(value))throw new Error('Invalid source fingerprint');return value;};
const validQueueId=(value:string)=>{if(!/^[a-z0-9-]{1,100}$/i.test(value))throw new Error('Invalid queue identifier');return value;};
const multiplier:Record<string,number>={B:1,KiB:1024,MiB:1024**2,GiB:1024**3,TiB:1024**4};
export function parseProbeSample(line:string):ProbeSample|null {
  const text=line.replace(/\x1b\[[0-9;]*[mK]/g,'');
  const match=text.match(/\[#\w+\s+([0-9.]+)(B|KiB|MiB|GiB|TiB)\/([0-9.]+)(B|KiB|MiB|GiB|TiB)\(\d+%\)/);
  if(!match)return null;
  const rate=text.match(/\bDL:([0-9.]+)(B|KiB|MiB|GiB|TiB)/);
  return {downloadedBytes:Number(match[1])*multiplier[match[2]],totalBytes:Number(match[3])*multiplier[match[4]],bytesPerSecond:rate?Number(rate[1])*multiplier[rate[2]]:0,peers:Number(text.match(/\bCN:(\d+)/)?.[1]||0),seeders:Number(text.match(/\bSD:(\d+)/)?.[1]||0)};
}
async function readResult(directory:string):Promise<ProbeResult|null>{try{return JSON.parse(await readFile(join(directory,'result.json'),'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}
async function saveResult(directory:string,result:unknown){const path=join(directory,'result.json');const temporary=`${path}.${randomUUID()}.tmp`;await writeFile(temporary,JSON.stringify(result,null,2),{mode:0o600});await rename(temporary,path);}
async function hasControl(directory:string):Promise<boolean>{for(const entry of await readdir(directory,{withFileTypes:true})){if(entry.name.endsWith('.aria2'))return true;if(entry.isDirectory()&&await hasControl(join(directory,entry.name)))return true;}return false;}

/** Partial files can lack their index; a failed partial probe is inconclusive, not a corrupt-media verdict. */
async function probePartialMedia(path:string):Promise<unknown>{
  if(!existsSync(path))return {status:'insufficient-data'};
  return new Promise(resolve=>{
    const child=spawn(process.env.TORPLEX_FFPROBE_BIN||'ffprobe',['-v','error','-probesize','8000000','-analyzeduration','5000000','-show_entries','format=duration:stream=codec_type,codec_name,width,height,pix_fmt,color_transfer,channels','-of','json',path],{stdio:['ignore','pipe','pipe']});
    let out='';let timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},10_000);
    child.stdout.on('data',chunk=>{if(out.length<100_000)out+=chunk.toString();});child.stderr.resume();
    child.once('error',()=>{clearTimeout(timer);resolve({status:'unavailable'});});
    child.once('close',code=>{clearTimeout(timer);try{const value=JSON.parse(out);resolve(code===0&&value.streams?.some((stream:any)=>stream.codec_type==='video')?{status:'readable-partial',...value,note:'Header/stream evidence only; full download verification still runs.'}:{status:'insufficient-data',timedOut});}catch{resolve({status:'insufficient-data',timedOut});}});
  });
}

/** Run in the web service's existing VPN policy. One descriptor owns one retained directory and lock. */
export async function runSourceProbe(input:{root:string;fingerprint:string;torrentPath:string;payloadName:string;files:IngestFile[];selectedFiles:number[];seconds:number;maxMiB:number;signal?:AbortSignal}):Promise<ProbeResult>{
  const {root,fingerprint,torrentPath,signal}=input;validFingerprint(fingerprint);
  if(!Number.isInteger(input.seconds)||input.seconds<10||input.seconds>90||!Number.isInteger(input.maxMiB)||input.maxMiB<8||input.maxMiB>256)throw new Error('Probe limits are 10–90 seconds and 8–256 MiB');
  const indexes=[...new Set(input.selectedFiles)].sort((a,b)=>a-b);
  if(!indexes.length||indexes.some(index=>!Number.isInteger(index)||!input.files.some(file=>file.index===index)))throw new Error('Select actual inspected torrent file indexes');
  const selected=input.files.filter(file=>indexes.includes(file.index));
  safeIngestPath(input.payloadName);if(input.payloadName.includes('/'))throw new Error('Unsafe torrent payload root');
  for(const file of selected){safeIngestPath(file.path);if(!/\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|srt|ass|ssa|vtt)$/i.test(file.path))throw new Error('Transfer probes only fetch media/subtitle files');}
  const networkArgs=aria2NetworkPolicyArgs(); // Fail closed before spawning if VPN is unavailable.
  const directory=join(root,'source-probes',fingerprint);await mkdir(directory,{recursive:true});
  return withManifestLock(directory,async()=>{
    signal?.throwIfAborted();
    const prior=await readResult(directory);
    if(prior&&((prior as any).adoptedBy||(prior as any).adoptingBy))throw new Error(`This probe is assigned to transfer ${(prior as any).adoptedBy||(prior as any).adoptingBy}; inspect its download status instead`);
    if(prior&&JSON.stringify(prior.selectedFiles)!==JSON.stringify(indexes))throw new Error('Reuse the same file selection when repeating this retained transfer trial');
    const payload=join(directory,'payload');await mkdir(payload,{recursive:true});
    const started=Date.now();const startedAt=new Date(started).toISOString();
    const baseline=prior?.downloadedBytes||0;
    let completed=baseline;let peak=0;let peers=0;let seeders=0;let samples=0;
    let reason:ProbeResult['stoppedBecause']='completed';let gracefulStop=true;let exitCode:number|null=null;let spawnFailed=false;
    const args=[`--dir=${payload}`,'--continue=true','--file-allocation=none',...networkArgs,'--bt-max-peers=40','--bt-enable-lpd=false','--enable-peer-exchange=true','--summary-interval=1','--console-log-level=notice','--enable-color=false','--human-readable=false','--download-result=hide','--bt-prioritize-piece=head=8M,tail=4M',`--select-file=${indexes.join(',')}`,torrentPath];
    await new Promise<void>(resolve=>{
      const child=spawn('aria2c',args,{stdio:['ignore','pipe','pipe']});
      let pending='';let stopping=false;let killTimer:ReturnType<typeof setTimeout>|undefined;
      const stop=(why:ProbeResult['stoppedBecause'])=>{if(stopping)return;stopping=true;reason=why;child.kill('SIGTERM');killTimer=setTimeout(()=>{gracefulStop=false;child.kill('SIGKILL');},15_000);};
      const timer=setTimeout(()=>stop('deadline'),input.seconds*1000);
      const abort=()=>stop('cancelled');signal?.addEventListener('abort',abort,{once:true});
      const consume=(chunk:Buffer)=>{pending+=chunk.toString();const lines=pending.split(/[\r\n]/);pending=lines.pop()!.slice(-100_000);for(const line of lines){const sample=parseProbeSample(line);if(!sample)continue;samples++;completed=Math.max(completed,sample.downloadedBytes);peak=Math.max(peak,sample.bytesPerSecond);peers=Math.max(peers,sample.peers);seeders=Math.max(seeders,sample.seeders);if(completed-baseline>=input.maxMiB*1024*1024)stop('byte-limit');}};
      child.stdout.on('data',consume);child.stderr.on('data',consume);
      child.once('error',()=>{spawnFailed=true;reason='error';});
      child.once('close',code=>{clearTimeout(timer);if(killTimer)clearTimeout(killTimer);signal?.removeEventListener('abort',abort);exitCode=code;if(code!==0&&!stopping)reason='error';resolve();});
    });
    if(spawnFailed)throw new Error('aria2c could not start in the service environment');
    const stopReason=reason as ProbeResult['stoppedBecause'];
    const elapsedSeconds=(Date.now()-started)/1000;
    const resumeControlPresent=await hasControl(payload);
    // A clean, completed selective transfer may omit the control file entirely.
    if(stopReason==='completed'&&exitCode===0)completed=Math.max(completed,selected.reduce((sum,file)=>sum+file.length,0));
    const primary=selected.find(file=>/\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i.test(file.path));
    const mediaPath=primary?(existsSync(join(payload,input.payloadName,primary.path))?join(payload,input.payloadName,primary.path):join(payload,primary.path)):'';
    const media=stopReason==='cancelled'?{status:'not-probed'}:primary?await probePartialMedia(mediaPath):{status:'not-probed'};
    const result:ProbeResult={fingerprint,startedAt,finishedAt:new Date().toISOString(),elapsedSeconds,selectedFiles:indexes,downloadedBytes:completed,newBytes:Math.max(0,completed-baseline),averageBytesPerSecond:Math.max(0,completed-baseline)/Math.max(elapsedSeconds,1),peakBytesPerSecond:peak,peers,seeders,samples,stoppedBecause:stopReason,exitCode,gracefulStop,resumeControlPresent,retained:true,media,note:stopReason==='error'?'The transfer failed; retained data is available. A failed short trial does not prove a permanently dead source.':'Bounded trial; speed is observed during this interval, not guaranteed. Byte limit is a soft stop threshold; in-flight pieces may exceed it.'};
    await saveResult(directory,result);
    signal?.throwIfAborted();return result;
  });
}

/** Adopt the complete payload directory, including aria2 piece state, before the runner can see its queue entry. */
export async function adoptProbePayload(root:string,fingerprint:string,queueId:string):Promise<{reused:boolean;bytes:number}>{
  validFingerprint(fingerprint);validQueueId(queueId);
  const directory=join(root,'source-probes',fingerprint);
  if(!existsSync(join(directory,'result.json')))return {reused:false,bytes:0};
  return withManifestLock(directory,async()=>{
    const result=await readResult(directory);const payload=join(directory,'payload');const target=join(root,'staging',queueId);
    if(!result)return {reused:false,bytes:0};
    const assigned=(result as any).adoptedBy||(result as any).adoptingBy;
    if(assigned&&assigned!==queueId)return {reused:false,bytes:0};
    if(!existsSync(payload)){
      if(assigned===queueId&&existsSync(target)){await saveResult(directory,{...result,adoptedBy:queueId,adoptedAt:new Date().toISOString()});return {reused:true,bytes:result.downloadedBytes};}
      return {reused:false,bytes:0};
    }
    if(!result.gracefulStop||!result.resumeControlPresent&&result.stoppedBecause!=='completed')return {reused:false,bytes:0};
    if(existsSync(target))return {reused:false,bytes:0}; // Never merge independently written torrent piece state.
    await saveResult(directory,{...result,adoptingBy:queueId});
    await mkdir(join(root,'staging'),{recursive:true});await rename(payload,target);
    await saveResult(directory,{...result,adoptedBy:queueId,adoptedAt:new Date().toISOString()});
    return {reused:true,bytes:result.downloadedBytes};
  });
}
