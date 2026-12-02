import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptProbePayload, parseProbeSample } from '../src/lib/server/acquisition-source-probe';

test('parses real aria2 progress formats and keeps listed seed counts separate from measured peers',()=>{
  expect(parseProbeSample('[#2fcb09 43MiB/1.5GiB(2%) CN:4 SD:1 DL:4KiB ETA:2d]')).toEqual({downloadedBytes:43*1024**2,totalBytes:1.5*1024**3,bytesPerSecond:4096,peers:4,seeders:1});
  expect(parseProbeSample('[#3ab91e 8388608B/1640509799B(0%) CN:7 SD:5 DL:4194304B]')?.seeders).toBe(5);
  expect(parseProbeSample('metadata not available yet')).toBe(null);
});
test('adopts partial payload plus piece control atomically, never merges with another staging directory',async()=>{
  const root=await mkdtemp(join(tmpdir(),'torplex-probe-adopt-'));const fingerprint='a'.repeat(64);const dir=join(root,'source-probes',fingerprint);
  try{await mkdir(join(dir,'payload'),{recursive:true});await writeFile(join(dir,'payload','movie.mp4'),'preserved movie bytes');await writeFile(join(dir,'payload','movie.mp4.aria2'),'resume bitfield');await writeFile(join(dir,'result.json'),JSON.stringify({gracefulStop:true,resumeControlPresent:true,downloadedBytes:123}));
    await mkdir(join(root,'staging','occupied'),{recursive:true});expect((await adoptProbePayload(root,fingerprint,'occupied')).reused).toBe(false);
    expect((await adoptProbePayload(root,fingerprint,'new-transfer')).reused).toBe(true);expect(await readFile(join(root,'staging','new-transfer','movie.mp4.aria2'),'utf8')).toBe('resume bitfield');expect(existsSync(join(dir,'payload'))).toBe(false);
    expect((await adoptProbePayload(root,fingerprint,'another-transfer')).reused).toBe(false);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('recovers a probe payload renamed before its final adoption receipt was written',async()=>{
  const root=await mkdtemp(join(tmpdir(),'torplex-probe-recovery-'));const fingerprint='c'.repeat(64);const dir=join(root,'source-probes',fingerprint);
  try{await mkdir(dir,{recursive:true});await mkdir(join(root,'staging','recovered'),{recursive:true});await writeFile(join(root,'staging','recovered','movie.mp4.aria2'),'retained state');await writeFile(join(dir,'result.json'),JSON.stringify({adoptingBy:'recovered',gracefulStop:true,resumeControlPresent:true,downloadedBytes:2048}));expect(await adoptProbePayload(root,fingerprint,'recovered')).toEqual({reused:true,bytes:2048});expect(JSON.parse(await readFile(join(dir,'result.json'),'utf8')).adoptedBy).toBe('recovered');expect((await adoptProbePayload(root,fingerprint,'unrelated')).reused).toBe(false);}finally{await rm(root,{recursive:true,force:true});}
});
test('real subprocess trial stops at the byte threshold, waits for graceful control flush, and reads partial stream evidence',async()=>{
  const root=await mkdtemp(join(tmpdir(),'torplex-probe-process-'));const bin=join(root,'bin');const fingerprint='b'.repeat(64);
  try{
    await mkdir(bin);await mkdir(join(root,'source-probes',fingerprint),{recursive:true});const torrentPath=join(root,'source-probes',fingerprint,'source.torrent');await writeFile(torrentPath,'fixture descriptor');
    const aria2=`#!${process.execPath}\nimport{mkdirSync,writeFileSync}from'node:fs';import{join}from'node:path';const dir=process.argv.find(x=>x.startsWith('--dir=')).slice(6);mkdirSync(join(dir,'Movie'),{recursive:true});writeFileSync(join(dir,'Movie','movie.mp4'),'partial stream');process.on('SIGTERM',()=>{writeFileSync(join(dir,'Movie.aria2'),'flushed piece state');process.exit(0);});console.log('[#abc123 0B/20000000B(0%) CN:0 SD:0 DL:0B]');setTimeout(()=>console.log('[#abc123 8388608B/20000000B(41%) CN:7 SD:5 DL:4194304B]'),150);setInterval(()=>{},1000);\n`;
    const ffprobe=`#!${process.execPath}\nimport{existsSync}from'node:fs';if(!existsSync(process.argv.at(-1)))process.exit(1);console.log(JSON.stringify({streams:[{codec_type:'video',codec_name:'h264',width:1920,height:1080}],format:{duration:'5460'}}));\n`;
    await writeFile(join(bin,'aria2c'),aria2);await chmod(join(bin,'aria2c'),0o755);await writeFile(join(bin,'ffprobe'),ffprobe);await chmod(join(bin,'ffprobe'),0o755);
    const module=join(process.cwd(),'src/lib/server/acquisition-source-probe.ts');const fixture=join(root,'run.ts');await writeFile(fixture,`import {runSourceProbe} from ${JSON.stringify(module)};const result=await runSourceProbe(${JSON.stringify({root,fingerprint,torrentPath,payloadName:'Movie',files:[{index:1,path:'movie.mp4',length:20000000}],selectedFiles:[1],seconds:10,maxMiB:8})});console.log(JSON.stringify(result));`);
    const child=Bun.spawn([process.execPath,fixture],{env:{...process.env,PATH:`${bin}:${process.env.PATH}`,TORPLEX_REQUIRE_VPN:'false',TORPLEX_VPN_INTERFACE:'',TORPLEX_FFPROBE_BIN:join(bin,'ffprobe')},stdout:'pipe',stderr:'pipe'});const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);expect(stderr).toBe('');expect(code).toBe(0);const result=JSON.parse(stdout);expect(result.stoppedBecause).toBe('byte-limit');expect(result.gracefulStop).toBe(true);expect(result.resumeControlPresent).toBe(true);expect(result.newBytes).toBe(8388608);expect(result.seeders).toBe(5);expect(result.media.status).toBe('readable-partial');expect(result.media.streams[0].codec_name).toBe('h264');
  }finally{await rm(root,{recursive:true,force:true});}
},15000);
