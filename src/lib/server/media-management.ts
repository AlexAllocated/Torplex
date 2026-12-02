import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { withManifestLock } from './manifest-lock';
import { assertPlexPathsIdle } from './plex-management';

type Schema = {type?:string|string[];properties?:Record<string,Schema>;required?:string[];additionalProperties?:boolean;items?:Schema;enum?:unknown[];minimum?:number;maximum?:number;maxLength?:number};
const text:Schema={type:'string',maxLength:4000};
const object=(properties:Record<string,Schema>):Schema=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const rootSchema:Schema={type:'string',enum:['movies','tv','watchthroughs','downloads']};
const reference=object({root:rootSchema,path:text});
const tool=(name:string,description:string,properties:Record<string,Schema>)=>({type:'function' as const,name,description,strict:true,parameters:object(properties)});
export const mediaManagementTools=[
  tool('media_roots','Discover configured media roots and filesystem capabilities. Paths in all media tools are relative to a named root. Existing manually built chronological watchthroughs are supported. Download staging is read-only here; remove_download owns its cleanup.',{}),
  tool('media_list','List one media directory with bounded pagination, including file sizes and inode identities. Empty path lists a root. Symlinks are identified but never followed. Inspect actual files before changing existing watchthroughs.',{target:reference,offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:200}}),
  tool('media_stat','Read actual file/directory identity, size and hardlink count. Matching device and inode means aliases share the same media. Empty path can inspect a root.',{target:reference}),
  tool('media_read_text','Read bounded subtitle, NFO, playlist or textual metadata content. Offset and limit count characters, not bytes. Binary video/image files cannot be read as text.',{target:reference,offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:131072}}),
  tool('media_write_text','Atomically create or explicitly replace a subtitle, NFO, playlist or textual metadata file. Replacements retain a private backup and break hardlinks so other aliases are not modified. Parent directory must already exist. Cannot edit active playback/import files. Match user instructions before writing.',{target:reference,content:{type:'string',maxLength:1048576},overwrite:{type:'boolean'},reason:text}),
  tool('media_change','Manage library files and existing fake shows: mkdir, move, copy, hardlink, or delete. Moves/copies/links never overwrite an existing destination; use temporary names for reorder cycles. Copy/hardlink apply to files; move/delete may apply to an entire subject directory, never a library root. Set destination equal to source for mkdir/delete. Delete requires recursive=true for directories. Deleting a hardlink preserves other copies. Downloads are read-only here. Stop associated transfers and protect active playback before changing media.',{action:{type:'string',enum:['mkdir','move','copy','hardlink','delete']},source:reference,destination:reference,recursive:{type:'boolean'},reason:text}),
];
export type MediaManagementContext={request:{id:string};toolCallId?:string;signal:AbortSignal;progress:(message:string)=>Promise<void>;assertPathsIdle?:(paths:string[],signal:AbortSignal)=>Promise<void>};
type Ref={root:string;path:string};
type Located={root:string;base:string;path:string;relative:string};
const textExtensions=new Set(['.srt','.ass','.ssa','.vtt','.sub','.nfo','.txt','.json','.xml','.csv','.tsv','.m3u','.m3u8','.cue','.md']);
const maximumTextBytes=4*1024*1024;
const batchRoot=()=>resolve(process.env.BATCH_DIR||'/media/plex/.downloads/torrent-batch');
function roots(){const base=resolve(process.env.MEDIA_ROOT||'/media/plex');return {movies:resolve(process.env.MOVIES_DIR||join(base,'Movies')),tv:resolve(process.env.TV_DIR||join(base,'TV Shows')),watchthroughs:resolve(process.env.WATCHTHROUGHS_DIR||join(base,'Watchthroughs')),downloads:join(batchRoot(),'staging')};}
const within=(path:string,base:string)=>path===base||path.startsWith(base+sep);
function validateRef(ref:Ref,allowRoot=false):Located{
  if(!ref||typeof ref.root!=='string'||typeof ref.path!=='string'||!Object.hasOwn(roots(),ref.root))throw new Error('Choose a configured media root and relative path');
  const base=roots()[ref.root as keyof ReturnType<typeof roots>];
  if(base==='/'||base===batchRoot()||within(batchRoot(),base)&&ref.root!=='downloads')throw new Error('Media root configuration overlaps protected application state');
  if(ref.path.length>4000||ref.path.includes('\\')||ref.path.includes('\0')||isAbsolute(ref.path)||ref.path.split('/').some(part=>part==='..'||part==='.'||part===''&&ref.path!==''))throw new Error('Use a safe relative media path without traversal');
  if(!ref.path&&!allowRoot)throw new Error('An entire library root cannot be changed');
  return {root:ref.root,base,path:join(base,ref.path),relative:ref.path};
}
async function checked(ref:Ref,options:{allowRoot?:boolean;missingLeaf?:boolean}={}):Promise<Located>{
  const location=validateRef(ref,options.allowRoot);
  // Check every component, including the configured root's parents. No symlink can
  // redirect a nominal library path into credentials, application state or another library.
  const parts=location.path.split(sep).filter(Boolean);let current:string=sep;
  for(let i=0;i<parts.length;i++){
    current=join(current,parts[i]);
    let info;try{info=await lstat(current);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'&&options.missingLeaf&&i===parts.length-1)return location;throw error;}
    if(info.isSymbolicLink())throw new Error('Media operations never follow symbolic links');
    if(i<parts.length-1&&!info.isDirectory())throw new Error('A media path parent is not a directory');
    if(!info.isDirectory()&&!info.isFile())throw new Error('Only regular media files and directories are supported');
  }
  const actual=await realpath(location.path);
  if(actual!==location.path||!within(actual,location.base))throw new Error('Media path escaped its configured root');
  return location;
}
function view(info:Awaited<ReturnType<typeof lstat>>){return {kind:info.isSymbolicLink()?'symlink':info.isDirectory()?'directory':info.isFile()?'file':'unsupported',bytes:info.size,modifiedAt:info.mtime.toISOString(),device:String(info.dev),inode:String(info.ino),hardlinks:info.nlink};}
async function inspectTree(path:string,signal:AbortSignal){
  let count=0,totalBytes=0;
  const walk=async(current:string):Promise<void>=>{signal.throwIfAborted();if(++count>50000)throw new Error('This change exceeds 50,000 entries; operate on smaller subject folders');const info=await lstat(current);if(info.isSymbolicLink()||!info.isFile()&&!info.isDirectory())throw new Error('The selected tree contains a symbolic link or unsupported entry');if(info.isFile()){totalBytes+=info.size;return;}for(const name of await readdir(current))await walk(join(current,name));};
  await walk(path);return {entries:count,bytes:totalBytes};
}
async function json(path:string,fallback:any){try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return fallback;throw error;}}
async function assertNoActiveImports(paths:string[]){
  const [manifest,state]=await Promise.all([json(join(batchRoot(),'manifest.json'),{items:[]}),json(join(batchRoot(),'state.json'),{items:{}})]);
  for(const item of manifest.items||[]){
    const value=state.items?.[item.id]||{};const status=value.status||'pending';
    if(status==='completed'||status==='failed'&&!value.importStartedAt)continue;
    const destination=item.destination?.path;if(typeof destination==='string'&&paths.some(path=>within(path,resolve(destination))||within(resolve(destination),path)))throw new Error(`Download ${item.id} still owns this library destination; cancel or finish it before changing its files`);
  }
}
async function guard(paths:string[],ctx:MediaManagementContext){ctx.signal.throwIfAborted();await assertNoActiveImports(paths);await (ctx.assertPathsIdle||assertPlexPathsIdle)(paths,ctx.signal);ctx.signal.throwIfAborted();}
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function atomicJson(path:string,value:unknown){const temp=path+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(value,null,2),{mode:0o600,flag:'wx'});await rename(temp,path);}
async function audited<T>(name:string,args:unknown,ctx:MediaManagementContext,prepare:()=>Promise<unknown>,action:()=>Promise<T>):Promise<T>{
  if(!ctx.request.id||typeof ctx.request.id!=='string')throw new Error('A conversation request is required for media changes');
  const reason=(args as any)?.reason;if(typeof reason!=='string'||reason.trim().length<3)throw new Error('Describe the user-requested media change');
  const directory=join(batchRoot(),'management-audit');await mkdir(directory,{recursive:true,mode:0o700});
  const id=fingerprint([ctx.request.id,ctx.toolCallId||randomUUID()]);const path=join(directory,`media-${id}.json`);const digest=fingerprint([name,args]);
  return withManifestLock(join(batchRoot(),'media-management'),async()=>{
    const previous=await json(path,null);
    if(previous&&previous.digest!==digest)throw new Error('A media operation identifier was reused with different arguments');
    if(previous?.status==='complete')return previous.result as T;
    if(previous)throw new Error('This media operation was interrupted or failed. Inspect its current paths before retrying with a new operation identifier');
    const before=await prepare();const record={version:1,id,requestId:ctx.request.id,toolCallId:ctx.toolCallId||null,name,digest,args: name==='media_write_text'?{...(args as any),content:'[stored separately]',contentHash:fingerprint((args as any).content)}:args,before,startedAt:new Date().toISOString(),status:'prepared'};
    await atomicJson(path,record);
    try{ctx.signal.throwIfAborted();const result=await action();(await import('./library-inventory')).invalidateLibraryInventoryCache();await atomicJson(path,{...record,status:'complete',finishedAt:new Date().toISOString(),result});return result;}
    catch(error){await atomicJson(path,{...record,status:'failed',finishedAt:new Date().toISOString(),error:error instanceof Error?error.message:String(error)});throw error;}
  });
}
async function noReplaceMove(source:string,destination:string,signal:AbortSignal){
  const before=await lstat(source),parent=await lstat(dirname(destination));
  if(before.dev!==parent.dev)throw new Error('An atomic move requires the same filesystem; copy, verify, then delete instead');
  // GNU mv uses renameat2(RENAME_NOREPLACE) where supported. --no-clobber prevents
  // replacing a destination created by another process after our initial check.
  await new Promise<void>((resolvePromise,reject)=>{
    const child=spawn('mv',['--no-clobber','--no-target-directory','--',source,destination],{stdio:['ignore','ignore','pipe']});let error='';
    child.stderr.on('data',chunk=>{if(error.length<1000)error+=String(chunk);});
    const abort=()=>child.kill('SIGTERM');signal.addEventListener('abort',abort,{once:true});
    child.once('error',cause=>{signal.removeEventListener('abort',abort);reject(cause);});
    child.once('close',code=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else if(code)reject(new Error(error.trim()||'Media move failed'));else resolvePromise();});
  });
  try{await lstat(source);throw new Error('Destination appeared during the move; source was preserved');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const after=await lstat(destination);if(after.dev!==before.dev||after.ino!==before.ino)throw new Error('Moved media identity could not be verified');
}
async function ensureAbsent(path:string){try{await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}throw new Error('Destination already exists; existing media was preserved');}
async function readText(location:Located){
  if(!textExtensions.has(extname(location.path).toLowerCase()))throw new Error('Only subtitle and textual metadata formats can be read or written');
  const file=await open(location.path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const info=await file.stat();if(!info.isFile()||info.size>maximumTextBytes)throw new Error('Text file exceeds the 4 MiB limit or is not a regular file');const bytes=await file.readFile();if(bytes.includes(0))throw new Error('Binary content cannot be read as text');return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}finally{await file.close();}
}

export async function executeMediaManagementTool(name:string,args:any,ctx:MediaManagementContext):Promise<{handled:boolean;result?:unknown}>{
  if(!mediaManagementTools.some(tool=>tool.name===name))return {handled:false};ctx.signal.throwIfAborted();
  if(name==='media_roots')return {handled:true,result:{roots:Object.entries(roots()).map(([id,path])=>({id,path,writable:id!=='downloads'})),notes:['Use root IDs and relative paths. No shell or arbitrary filesystem access is granted.','Existing hand-built Watchthroughs are manageable. Use Plex metadata tools to preserve rating keys and watched state when reordering.','Video copies may be large; hardlink adds an alias without duplicating media bytes. Deleting an alias never deletes another hardlink.','Cancel associated downloads before removing imported media. Use remove_download for staging cleanup.']}};
  if(name==='media_list'){
    const location=await checked(args.target,{allowRoot:true});const info=await lstat(location.path);if(!info.isDirectory())throw new Error('List requires a directory; use media_stat for a file');
    const offset=Number(args.offset),limit=Number(args.limit);if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)throw new Error('Invalid media listing page');
    const names=(await readdir(location.path)).sort((a,b)=>a.localeCompare(b));const entries=await Promise.all(names.slice(offset,offset+limit).map(async child=>({name:child,path:location.relative?location.relative+'/'+child:child,...view(await lstat(join(location.path,child)))})));
    return {handled:true,result:{root:location.root,path:location.relative,total:names.length,entries,nextOffset:offset+limit<names.length?offset+limit:null}};
  }
  if(name==='media_stat'){const location=await checked(args.target,{allowRoot:true});return {handled:true,result:{root:location.root,path:location.relative,...view(await lstat(location.path))}};}
  if(name==='media_read_text'){
    const location=await checked(args.target);const content=await readText(location);const offset=Number(args.offset),limit=Number(args.limit);if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>131072)throw new Error('Invalid text page');
    return {handled:true,result:{root:location.root,path:location.relative,length:content.length,offset,content:content.slice(offset,offset+limit),nextOffset:offset+limit<content.length?offset+limit:null}};
  }
  if(name==='media_write_text'){
    const location=validateRef(args.target);if(location.root==='downloads')throw new Error('Download staging is read-only; use download controls');
    if(!textExtensions.has(extname(location.path).toLowerCase())||typeof args.content!=='string'||args.content.length>1048576||args.content.includes('\0')||Buffer.byteLength(args.content)>maximumTextBytes)throw new Error('Provide bounded subtitle or textual metadata content');
    let before:any;
    const result=await audited(name,args,ctx,async()=>{
      await checked(args.target,{missingLeaf:true});await guard([location.path],ctx);
      const info=await lstat(location.path).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;});
      if(info&&!args.overwrite)throw new Error('Destination already exists; request an explicit replacement');
      if(info&&!info.isFile())throw new Error('Cannot replace a directory with text');
      if(info){const original=await readText(location);const backup=join(batchRoot(),'management-audit',`text-${randomUUID()}${extname(location.path)}`);await writeFile(backup,original,{mode:0o600,flag:'wx'});before={...view(info),backup};}else before=null;
      return before;
    },async()=>{
      await checked(args.target,{missingLeaf:true});const temp=join(dirname(location.path),`.torplex-${randomUUID()}.tmp`);
      try{await writeFile(temp,args.content,{flag:'wx',mode:before?Number((await lstat(location.path)).mode)&0o777:0o644});
        if(args.overwrite&&before)await rename(temp,location.path);else{await link(temp,location.path);await unlink(temp);}
      }finally{await rm(temp,{force:true});}
      return {written:true,root:location.root,path:location.relative,bytes:Buffer.byteLength(args.content),replaced:Boolean(before),backup:before?.backup||null};
    });return {handled:true,result};
  }
  const source=validateRef(args.source),destination=validateRef(args.destination);
  if(source.root==='downloads'||destination.root==='downloads')throw new Error('Download staging is read-only; use remove_download for its cleanup');
  if(!['mkdir','move','copy','hardlink','delete'].includes(args.action))throw new Error('Unsupported media action');
  if(['mkdir','delete'].includes(args.action)&&(source.path!==destination.path))throw new Error('For mkdir/delete set destination equal to source');
  if(['move','copy','hardlink'].includes(args.action)&&(source.path===destination.path||within(destination.path,source.path)))throw new Error('Choose a distinct destination outside the source tree');
  let sourceInfo:Awaited<ReturnType<typeof lstat>>|undefined;
  const result=await audited(name,args,ctx,async()=>{
    await checked(args.source,{missingLeaf:args.action==='mkdir'});
    if(args.action==='mkdir'){await ensureAbsent(source.path);await guard([source.path],ctx);return null;}
    sourceInfo=await lstat(source.path);const tree=await inspectTree(source.path,ctx.signal);
    if(['copy','hardlink'].includes(args.action)&&!sourceInfo.isFile())throw new Error('Copy and hardlink operate on individual files');
    if(args.action==='delete'&&sourceInfo.isDirectory()&&!args.recursive)throw new Error('Directory deletion requires recursive=true');
    if(['move','copy','hardlink'].includes(args.action)){await checked(args.destination,{missingLeaf:true});await ensureAbsent(destination.path);}
    await guard(args.action==='copy'||args.action==='hardlink'?[destination.path]:args.action==='move'?[source.path,destination.path]:[source.path],ctx);
    return {source:view(sourceInfo),tree};
  },async()=>{
    // Revalidate just before mutation, after any network playback checks.
    await checked(args.source,{missingLeaf:args.action==='mkdir'});
    if(args.action==='mkdir')await mkdir(source.path,{mode:0o755});
    else if(args.action==='delete')await rm(source.path,{recursive:Boolean(args.recursive),force:false});
    else{
      await checked(args.destination,{missingLeaf:true});await ensureAbsent(destination.path);
      if(args.action==='move')await noReplaceMove(source.path,destination.path,ctx.signal);
      else if(args.action==='hardlink')await link(source.path,destination.path);
      else{
        const temp=join(dirname(destination.path),`.torplex-copy-${randomUUID()}.tmp`);
        try{await copyFile(source.path,temp,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);ctx.signal.throwIfAborted();await link(temp,destination.path);}finally{await rm(temp,{force:true});}
      }
    }
    return {changed:true,action:args.action,source:args.source,...(['move','copy','hardlink'].includes(args.action)?{destination:args.destination}:{}),otherHardlinksPreserved:args.action==='delete'&&Boolean(sourceInfo?.isFile()&&sourceInfo.nlink>1)};
  });return {handled:true,result};
}
