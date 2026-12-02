import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { executeMediaManagementTool, type MediaManagementContext } from '../src/lib/server/media-management';

async function fixture(run:(f:{base:string;batch:string;movies:string;tv:string;watch:string;ctx:MediaManagementContext;call:(name:string,args:any,extra?:Partial<MediaManagementContext>)=>Promise<any>})=>Promise<void>){
  const base=await mkdtemp(join(tmpdir(),'torplex-media-management-'));const batch=join(base,'.downloads','torrent-batch');
  const env={MEDIA_ROOT:process.env.MEDIA_ROOT,BATCH_DIR:process.env.BATCH_DIR,MOVIES_DIR:process.env.MOVIES_DIR,TV_DIR:process.env.TV_DIR,WATCHTHROUGHS_DIR:process.env.WATCHTHROUGHS_DIR};
  process.env.MEDIA_ROOT=base;process.env.BATCH_DIR=batch;delete process.env.MOVIES_DIR;delete process.env.TV_DIR;delete process.env.WATCHTHROUGHS_DIR;
  const movies=join(base,'Movies'),tv=join(base,'TV Shows'),watch=join(base,'Watchthroughs');
  await Promise.all([movies,tv,watch,join(batch,'staging')].map(path=>mkdir(path,{recursive:true})));
  const ctx:MediaManagementContext={request:{id:'test-request'},signal:new AbortController().signal,progress:async()=>{},assertPathsIdle:async()=>{}};
  const call=async(name:string,args:any,extra:Partial<MediaManagementContext>={})=>(await executeMediaManagementTool(name,args,{...ctx,toolCallId:randomUUID(),...extra})).result;
  try{await run({base,batch,movies,tv,watch,ctx,call});}finally{for(const [key,value] of Object.entries(env)){if(value===undefined)delete process.env[key];else process.env[key]=value;}await rm(base,{recursive:true,force:true});}
}
const ref=(root:string,path:string)=>({root,path});
const change=(action:string,source:any,destination=source,recursive=false)=>({action,source,destination,recursive,reason:'User requested this media management change'});

test('media discovery and pagination expose only configured roots; staging stays read-only',()=>fixture(async f=>{
  const roots=await f.call('media_roots',{});expect(roots.roots.map((r:any)=>r.id)).toEqual(['movies','tv','watchthroughs','downloads']);expect(roots.roots.find((r:any)=>r.id==='downloads').writable).toBe(false);
  await mkdir(join(f.tv,'Example Show'));await writeFile(join(f.tv,'Example Show','episode.mkv'),'video');await writeFile(join(f.tv,'Example Show','episode.srt'),'captions');
  const page=await f.call('media_list',{target:ref('tv','Example Show'),offset:0,limit:1});expect(page.total).toBe(2);expect(page.entries).toHaveLength(1);expect(page.nextOffset).toBe(1);expect(page.entries[0].inode).toBeTruthy();
  await expect(f.call('media_change',change('mkdir',ref('downloads','new')))).rejects.toThrow('read-only');
  await expect(f.call('media_write_text',{target:ref('downloads','new.srt'),content:'a',overwrite:false,reason:'Explicit edit'})).rejects.toThrow('read-only');
}));

test('root deletion, traversal, symlink parents and symlinks inside recursive operations are rejected',()=>fixture(async f=>{
  for(const path of ['', '../outside', '/etc/passwd', 'folder/../outside', 'folder\\outside'])await expect(f.call('media_change',change('delete',ref('tv',path),ref('tv',path),true))).rejects.toThrow();
  const outside=join(f.base,'private.txt');await writeFile(outside,'must remain private');await symlink(outside,join(f.tv,'shortcut.txt'));
  await expect(f.call('media_read_text',{target:ref('tv','shortcut.txt'),offset:0,limit:100})).rejects.toThrow('symbolic');
  await mkdir(join(f.tv,'Subject'));await symlink(f.movies,join(f.tv,'Subject','external'));
  await expect(f.call('media_change',change('delete',ref('tv','Subject'),ref('tv','Subject'),true))).rejects.toThrow('symbolic');
  expect(await readFile(outside,'utf8')).toBe('must remain private');
  await symlink(f.movies,join(f.tv,'redirect'));
  await expect(f.call('media_write_text',{target:ref('tv','redirect/new.srt'),content:'new',overwrite:false,reason:'Explicit edit'})).rejects.toThrow('symbolic');
}));

test('a manually built fake show can link media, move aliases and delete aliases without losing originals',()=>fixture(async f=>{
  await mkdir(join(f.movies,'Original Movie'));await writeFile(join(f.movies,'Original Movie','movie.mkv'),'original video');
  await f.call('media_change',change('mkdir',ref('watchthroughs','Chronology')));
  await f.call('media_change',change('hardlink',ref('movies','Original Movie/movie.mkv'),ref('watchthroughs','Chronology/S01E01.mkv')));
  const original=await stat(join(f.movies,'Original Movie','movie.mkv'));expect((await stat(join(f.watch,'Chronology','S01E01.mkv'))).ino).toBe(original.ino);
  await f.call('media_change',change('move',ref('watchthroughs','Chronology/S01E01.mkv'),ref('watchthroughs','Chronology/S01E02.mkv')));
  expect((await stat(join(f.watch,'Chronology','S01E02.mkv'))).ino).toBe(original.ino);
  const removed=await f.call('media_change',change('delete',ref('watchthroughs','Chronology/S01E02.mkv')));
  expect(removed.otherHardlinksPreserved).toBe(true);expect(await readFile(join(f.movies,'Original Movie','movie.mkv'),'utf8')).toBe('original video');
}));

test('subtitle replacements are atomic, backed up, and do not mutate an original hardlinked subtitle',()=>fixture(async f=>{
  await mkdir(join(f.tv,'Original'));await mkdir(join(f.watch,'Chronology'));await writeFile(join(f.tv,'Original','episode.srt'),'old captions');
  await f.call('media_change',change('hardlink',ref('tv','Original/episode.srt'),ref('watchthroughs','Chronology/custom.srt')));
  const args={target:ref('watchthroughs','Chronology/custom.srt'),content:'fixed captions',overwrite:true,reason:'User asked to fix caption timing'};
  const result=await f.call('media_write_text',args,{toolCallId:'same-write'});
  expect(await readFile(join(f.watch,'Chronology','custom.srt'),'utf8')).toBe('fixed captions');expect(await readFile(join(f.tv,'Original','episode.srt'),'utf8')).toBe('old captions');expect(await readFile(result.backup,'utf8')).toBe('old captions');
  expect((await stat(join(f.tv,'Original','episode.srt'))).ino).not.toBe((await stat(join(f.watch,'Chronology','custom.srt'))).ino);
  expect(await f.call('media_write_text',args,{toolCallId:'same-write'})).toEqual(result);
  await expect(f.call('media_write_text',{...args,content:'different'},{toolCallId:'same-write'})).rejects.toThrow('different arguments');
  const audit=(await readdir(join(f.batch,'management-audit'))).filter(name=>name.startsWith('media-'));expect(audit.length).toBe(2);
  const records=await Promise.all(audit.map(name=>readFile(join(f.batch,'management-audit',name),'utf8')));expect(records.join('')).not.toContain('fixed captions');expect(records.some(text=>JSON.parse(text).before?.backup===result.backup)).toBe(true);
}));

test('copy and move preserve an existing target and directory moves retain media identity',()=>fixture(async f=>{
  await mkdir(join(f.tv,'One'));await mkdir(join(f.tv,'Two'));await writeFile(join(f.tv,'One','episode.mkv'),'one');await writeFile(join(f.tv,'Two','episode.mkv'),'two');
  for(const action of ['move','copy','hardlink'])await expect(f.call('media_change',change(action,ref('tv','One/episode.mkv'),ref('tv','Two/episode.mkv')))).rejects.toThrow('already exists');
  expect(await readFile(join(f.tv,'Two','episode.mkv'),'utf8')).toBe('two');
  const original=await stat(join(f.tv,'One','episode.mkv'));await f.call('media_change',change('move',ref('tv','One'),ref('tv','Renamed')));expect((await stat(join(f.tv,'Renamed','episode.mkv'))).ino).toBe(original.ino);
  await f.call('media_change',change('copy',ref('tv','Renamed/episode.mkv'),ref('tv','Two/copied.mkv')));expect(await readFile(join(f.tv,'Two','copied.mkv'),'utf8')).toBe('one');
  await expect(f.call('media_change',change('delete',ref('tv','Renamed')))).rejects.toThrow('recursive');
  await f.call('media_change',change('delete',ref('tv','Renamed'),ref('tv','Renamed'),true));expect(await readFile(join(f.tv,'Two','copied.mkv'),'utf8')).toBe('one');
}));

test('active playback and pending import ownership block media mutations',()=>fixture(async f=>{
  await mkdir(join(f.tv,'Playing'));await writeFile(join(f.tv,'Playing','episode.mkv'),'video');
  await expect(f.call('media_change',change('delete',ref('tv','Playing'),ref('tv','Playing'),true),{assertPathsIdle:async()=>{throw new Error('Playing in Plex');}})).rejects.toThrow('Playing in Plex');
  expect(await readFile(join(f.tv,'Playing','episode.mkv'),'utf8')).toBe('video');
  await writeFile(join(f.batch,'manifest.json'),JSON.stringify({items:[{id:'download-one',destination:{path:join(f.tv,'Playing')}}]}));
  await writeFile(join(f.batch,'state.json'),JSON.stringify({items:{'download-one':{status:'pending'}}}));
  await expect(f.call('media_change',change('delete',ref('tv','Playing'),ref('tv','Playing'),true))).rejects.toThrow('still owns');
  await writeFile(join(f.batch,'state.json'),JSON.stringify({items:{'download-one':{status:'failed',cancelled:true}}}));
  await f.call('media_change',change('delete',ref('tv','Playing'),ref('tv','Playing'),true));
}));

test('text operations enforce bounds and binary protection while supporting paged subtitles',()=>fixture(async f=>{
  await mkdir(join(f.tv,'Subject'));await writeFile(join(f.tv,'Subject','episode.srt'),'abcdefgh');
  expect(await f.call('media_read_text',{target:ref('tv','Subject/episode.srt'),offset:2,limit:3})).toMatchObject({content:'cde',nextOffset:5,length:8});
  await expect(f.call('media_write_text',{target:ref('tv','Subject/episode.srt'),content:'new',overwrite:false,reason:'Explicit edit'})).rejects.toThrow('already exists');
  await expect(f.call('media_write_text',{target:ref('tv','Subject/video.mkv'),content:'not a video',overwrite:false,reason:'Explicit edit'})).rejects.toThrow('textual');
  await expect(f.call('media_write_text',{target:ref('tv','Subject/huge.srt'),content:'x'.repeat(1048577),overwrite:false,reason:'Explicit edit'})).rejects.toThrow('bounded');
  await writeFile(join(f.tv,'Subject','binary.srt'),Buffer.from([65,0,66]));await expect(f.call('media_read_text',{target:ref('tv','Subject/binary.srt'),offset:0,limit:100})).rejects.toThrow('Binary');
  await writeFile(join(f.tv,'Subject','huge.srt'),'x'.repeat(4*1024*1024+1));await expect(f.call('media_read_text',{target:ref('tv','Subject/huge.srt'),offset:0,limit:100})).rejects.toThrow('4 MiB');
}));


test('an interrupted operation cannot delete newly recreated media on replay',()=>fixture(async f=>{
  await mkdir(join(f.tv,'Subject'));await writeFile(join(f.tv,'Subject','episode.mkv'),'newly recreated media');
  const args=change('delete',ref('tv','Subject/episode.mkv'));const callId='interrupted-delete';
  const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory=join(f.batch,'management-audit');await mkdir(directory,{recursive:true});
  await writeFile(join(directory,'media-'+hash([f.ctx.request.id,callId])+'.json'),JSON.stringify({digest:hash(['media_change',args]),status:'prepared',before:{inode:'old inode'}}));
  await expect(f.call('media_change',args,{toolCallId:callId})).rejects.toThrow('interrupted or failed');
  expect(await readFile(join(f.tv,'Subject','episode.mkv'),'utf8')).toBe('newly recreated media');
}));
