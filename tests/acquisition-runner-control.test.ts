import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginTransferReplacement, requestTransferReplacementPhase, waitForTransferReplacement } from '../src/lib/server/acquisition-transfer-control';
import { withManifestLock } from '../src/lib/server/manifest-lock';

test('the real runner gracefully releases a held old process, starts only the committed replacement, and imports its canonical route',async()=>{
  const root=await mkdtemp(join(tmpdir(),'torplex-runner-control-'));const bin=join(root,'bin');let runner:ReturnType<typeof Bun.spawn>|undefined;
  const readState=async()=>JSON.parse(await readFile(join(root,'state.json'),'utf8').catch(()=>'{}'));
  const until=async(predicate:()=>Promise<boolean>)=>{const deadline=Date.now()+15_000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,50));}throw new Error('Runner fixture timed out');};
  try{
    await mkdir(bin);await mkdir(join(root,'torrents'));await writeFile(join(root,'torrents','fixture.torrent'),'fixture descriptor');
    const fake=`#!${process.execPath}\nimport{mkdirSync,writeFileSync}from'node:fs';import{join}from'node:path';const dir=process.argv.find(x=>x.startsWith('--dir=')).slice(6);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'test-child.pid'),String(process.pid));writeFileSync(join(dir,'movie.mp4'),'data');if(dir.endsWith('/new'))process.exit(0);process.on('SIGTERM',()=>{writeFileSync(join(dir,'movie.mp4.aria2'),'flushed resumable pieces');process.exit(0);});setInterval(()=>console.log('[#abc123 4B/10000000B(0%) CN:1 SD:1 DL:1B]'),100);\n`;
    await writeFile(join(bin,'aria2c'),fake);await chmod(join(bin,'aria2c'),0o755);
    const item=(id:string)=>({id,title:`Fixture ${id}`,torrentFile:'fixture.torrent',payloadName:'movie.mp4',totalBytes:4,fileCount:1,selectFiles:[1],selectedPaths:['movie.mp4'],ingest:{requestId:'request',workId:'movie',catalogKey:'movie:fixture:2026',unitKeys:['movie']},destination:{type:'movie',path:join(root,'Movies','Fixture (2026)')},organize:{strategy:'routeFiles',files:[{sourcePath:'movie.mp4',relativeDestination:'Fixture (2026).mp4',length:4}]},postDownload:{verifyStreams:false,scanForMalware:false,ensureEnglishSubtitles:false,verifyCanonicalMetadata:false,verifyArtwork:false,validateMetadataWithAi:false,refreshPlex:false}});
    await writeFile(join(root,'manifest.json'),JSON.stringify({items:[item('old')]}));await writeFile(join(root,'state.json'),JSON.stringify({items:{}}));
    runner=Bun.spawn([process.execPath,join(process.cwd(),'run-batch.ts')],{env:{...process.env,PATH:`${bin}:${process.env.PATH}`,BATCH_DIR:root,MEDIA_ROOT:root,MOVIES_DIR:join(root,'Movies'),TV_DIR:join(root,'TV'),TORPLEX_REQUIRE_VPN:'false',TORPLEX_VPN_INTERFACE:'',MAX_CONCURRENT_DOWNLOADS:'1',ADAPTIVE_CONCURRENCY:'false',MEDIA_CHOWN:'',TORPLEX_INGEST_WORKER:'false'},stdout:'pipe',stderr:'pipe'});
    await until(async()=>existsSync(join(root,'staging','old','test-child.pid'))&&(await readState()).items?.old?.status==='active');
    const op=await beginTransferReplacement(root,'old','new');await waitForTransferReplacement(root,op,'ready',undefined,10_000);
    expect((await readState()).items.old.payloadStatus).toBe('downloading'); // Exit 0 on SIGTERM must not become a completed payload.
    expect(await readFile(join(root,'staging','old','movie.mp4.aria2'),'utf8')).toBe('flushed resumable pieces');
    await withManifestLock(root,async()=>{const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));manifest.items.push(item('new'));await writeFile(join(root,'manifest.json'),JSON.stringify(manifest));});
    await new Promise(resolve=>setTimeout(resolve,2200));expect(existsSync(join(root,'staging','new'))).toBe(false);
    await requestTransferReplacementPhase(root,op,'commit');await waitForTransferReplacement(root,op,'committed',undefined,10_000);
    await until(async()=>(await readState()).items?.new?.status==='completed');
    const state=await readState();expect(state.items.old.status).toBe('failed');expect(state.items.old.replacementQueueId).toBe('new');expect(state.items.new.importStartedAt).toBeUndefined();expect(await readFile(join(root,'Movies','Fixture (2026)','Fixture (2026).mp4'),'utf8')).toBe('data');expect(existsSync(join(root,'staging','old','movie.mp4'))).toBe(true);
  }finally{
    runner?.kill('SIGTERM');if(runner){await runner.exited;const errors=runner.stderr instanceof ReadableStream?await new Response(runner.stderr).text():'';if(errors.trim())console.error(errors);}
    for(const id of ['old','new']){const pid=Number(await readFile(join(root,'staging',id,'test-child.pid'),'utf8').catch(()=>''));if(pid>0){try{process.kill(pid,'SIGTERM');}catch{}}}
    await rm(root,{recursive:true,force:true});
  }
},30_000);
