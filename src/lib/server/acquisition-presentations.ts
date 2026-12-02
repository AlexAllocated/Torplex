import { mkdir, link, stat, lstat, realpath, readdir, writeFile, rename } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IngestRequest } from './ingest-model';
import { catalogKey } from './ingest-model';
import type { Presentation } from './acquisition-agent-model';
import type { LibraryInventoryItem } from './library-inventory';
import { safeMediaName, safeIngestPath } from './ingest-files';
import { readJsonFile } from './acquisition-sync';

export const presentationRoot=()=>process.env.WATCHTHROUGHS_DIR||'/media/plex/Watchthroughs';
async function atomicJson(path:string,value:unknown){const temp=`${path}.${randomUUID()}.tmp`;await writeFile(temp,JSON.stringify(value,null,2),{mode:0o600});await rename(temp,path);}
async function containedDirectory(base:string,path:string){await mkdir(path,{recursive:true});const actual=await realpath(path);if(actual!==base&&!actual.startsWith(base+sep))throw new Error('Presentation path escapes its library');return actual;}
export async function linkPresentationFile(source:string,target:string,allowedSourceRoots:string[],base:string){
  const src=await realpath(source);const roots=await Promise.all(allowedSourceRoots.map(p=>realpath(p)));
  if(!roots.some(root=>src.startsWith(root+sep)))throw new Error('Presentation source must be an existing normal movie/show file');
  const original=await stat(src);if(!original.isFile()||!original.size)throw new Error('Presentation source is not a readable media file');
  await containedDirectory(base,dirname(target));
  try{
    const existing=await lstat(target);
    if(existing.isSymbolicLink()||existing.dev!==original.dev||existing.ino!==original.ino)throw new Error('Presentation target already contains different media; it was preserved');
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    try{await link(src,target);}catch(error){if((error as NodeJS.ErrnoException).code==='EXDEV')throw new Error('Custom views require the watchthrough and normal media libraries on the same filesystem');throw error;}
  }
}
async function plex(path:string,signal:AbortSignal,method='GET',params?:Record<string,string>){
  const url=new URL(path,(process.env.PLEX_URL||'http://127.0.0.1:32400').replace(/\/$/,'')+'/');
  for(const [key,value] of Object.entries(params||{}))url.searchParams.set(key,value);
  const response=await fetch(url,{method,headers:{Accept:'application/json','X-Plex-Token':process.env.PLEX_TOKEN||''},signal:AbortSignal.any([signal,AbortSignal.timeout(20_000)])});
  if(!response.ok)throw new Error(`Plex presentation update HTTP ${response.status}`);
  const body=await response.text();return body?JSON.parse(body):{};
}
export async function refreshNormalLibraries(signal:AbortSignal){
  for(const id of [process.env.PLEX_MOVIE_SECTION_ID||'1',process.env.PLEX_SHOW_SECTION_ID||'2'])await plex(`/library/sections/${encodeURIComponent(id)}/refresh`,signal);
  const {invalidateLibraryInventoryCache}=await import('./library-inventory');
  invalidateLibraryInventoryCache();
}
async function presentationSection(signal:AbortSignal){
  const sections=(await plex('/library/sections',signal)).MediaContainer?.Directory||[];
  const configured=process.env.PLEX_WATCHTHROUGH_SECTION_ID;
  let section=sections.find((s:any)=>s.type==='show'&&(configured?s.key===configured:s.Location?.some((l:any)=>resolve(l.path)===resolve(presentationRoot()))));
  if(section&&!section.Location?.some((l:any)=>resolve(l.path)===resolve(presentationRoot())))throw new Error('Configured watchthrough section does not contain the presentation directory');
  if(!section){
    await plex('/library/sections',signal,'POST',{name:'Watchthroughs',type:'show',agent:'tv.plex.agents.series',scanner:'Plex TV Series',language:'en-US',location:presentationRoot()});
    section=(await plex('/library/sections',signal)).MediaContainer?.Directory?.find((s:any)=>s.type==='show'&&s.Location?.some((l:any)=>resolve(l.path)===resolve(presentationRoot())));
  }
  if(!section)throw new Error('Plex watchthrough library is not available');return String(section.key);
}
async function updateMetadata(section:string,id:string,type:number,values:Record<string,string>,signal:AbortSignal){
  const params:Record<string,string>={type:String(type),id};
  for(const [key,value] of Object.entries(values)){params[`${key}.value`]=value;params[`${key}.locked`]='1';}
  await plex(`/library/sections/${section}/all`,signal,'PUT',params);
}
export async function applyPresentation(request:IngestRequest,p:Presentation,inventory:LibraryInventoryItem[],signal:AbortSignal){
  await mkdir(presentationRoot(),{recursive:true});const base=await realpath(presentationRoot());
  const folder=join(base,safeMediaName(p.title));
  await containedDirectory(base,folder);
  const receiptPath=join(folder,'torplex-presentation.json');
  const savedReceipt=await readJsonFile(receiptPath,null);
  const receipt=savedReceipt||{id:p.id,entries:{},metadataVersion:''};
  if(receipt.id!==p.id)throw new Error('This custom show belongs to another presentation; choose a distinct title');
  // Never claim an existing hand-built watchthrough or replace its mappings.
  if(!savedReceipt&&(await readdir(folder)).some(name=>name!=='torplex-presentation.json'))throw new Error('An existing custom show uses this folder. Preserve it and use a distinct presentation title.');
  if(!savedReceipt)await atomicJson(receiptPath,receipt);
  let waiting=0;let linked=0;let changed=false;
  const sourceRoots=[process.env.MOVIES_DIR||'/media/plex/Movies',process.env.TV_DIR||'/media/plex/TV Shows'];
  for(const entry of p.entries){
    signal.throwIfAborted();
    const work=request.works.find(w=>w.id===entry.workId);const unit=work?.units.find(u=>u.key===entry.unitKey);
    if(!work||!unit)throw new Error('Presentation references a missing catalog entry');
    const owned=inventory.find(item=>item.source==='plex'&&catalogKey(item)===catalogKey(work));
    const source=work.type==='movie'?owned?.path:owned?.episodes?.find(e=>e.season===unit.season&&e.episode===unit.episode&&e.compatible)?.path;
    if(unit.status!=='complete'||!source){waiting++;continue;}
    const slot=`${entry.season}:${entry.episode}`;
    const previous=receipt.entries[slot];
    if(previous&&(previous.workId!==entry.workId||previous.unitKey!==entry.unitKey))throw new Error('Existing custom episode identity changed; preserved its media and watch state');
    const filename=`${safeMediaName(p.title)} - S${String(entry.season).padStart(2,'0')}E${String(entry.episode).padStart(2,'0')} - ${safeMediaName(entry.title)}${extname(source)}`;
    const relative=previous?.relativePath||join(`Season ${String(entry.season).padStart(2,'0')}`,filename);
    safeIngestPath(relative);const target=join(folder,relative);
    await linkPresentationFile(source,target,sourceRoots,base);
    // Captions remain independent files; hard-link them alongside the additional video name.
    const stem=source.slice(0,-extname(source).length);const targetStem=target.slice(0,-extname(target).length);
    for(const name of await readdir(dirname(source))){
      const path=join(dirname(source),name);
      if(path.startsWith(stem+'.')&&/\.(srt|ass|ssa|vtt)$/i.test(path))await linkPresentationFile(path,targetStem+path.slice(stem.length),sourceRoots,base);
    }
    receipt.entries[slot]={workId:entry.workId,unitKey:entry.unitKey,source,relativePath:relative};
    linked++;if(!previous)changed=true;
    // A crash after linking is recovered by inode validation on the next pass.
    await atomicJson(receiptPath,receipt);
  }
  if(!linked){p.status='pending';p.message=`Waiting for ${waiting} normal library entries`;return;}
  const section=await presentationSection(signal);
  const version=JSON.stringify([p.title,p.summary,p.seasons,p.entries,Object.keys(receipt.entries)]);
  if(changed||receipt.metadataVersion!==version){
    await plex(`/library/sections/${section}/refresh`,signal,'GET',{path:folder});
    const all=(await plex(`/library/sections/${section}/all`,signal)).MediaContainer?.Metadata||[];
    let show:any;
    // Match by the actual episode paths, not an accidental online title match.
    for(const candidate of all){
      if(receipt.ratingKey&&String(candidate.ratingKey)!==String(receipt.ratingKey))continue;
      const leaves=(await plex(`/library/metadata/${candidate.ratingKey}/allLeaves`,signal)).MediaContainer?.Metadata||[];
      if(leaves.some((e:any)=>e.Media?.some((m:any)=>m.Part?.some((part:any)=>part.file?.startsWith(folder+'/'))))){show=candidate;break;}
    }
    if(!show){p.status='applying';p.message='Waiting for Plex to scan the additional view';return;}
    if(!receipt.unmatched){await plex(`/library/metadata/${show.ratingKey}/unmatch`,signal,'PUT');receipt.unmatched=true;receipt.ratingKey=show.ratingKey;await atomicJson(receiptPath,receipt);}
    await updateMetadata(section,String(show.ratingKey),2,{title:p.title,summary:p.summary},signal);
    const seasons=(await plex(`/library/metadata/${show.ratingKey}/children`,signal)).MediaContainer?.Metadata||[];
    for(const season of seasons){const desired=p.seasons.find(s=>s.number===season.index);if(desired&&(!receipt.metadataVersion||season.title!==desired.title))await updateMetadata(section,String(season.ratingKey),3,{title:desired.title},signal);}
    const episodes=(await plex(`/library/metadata/${show.ratingKey}/allLeaves`,signal)).MediaContainer?.Metadata||[];
    let updated=0;
    for(const episode of episodes){
      const desired=p.entries.find(e=>e.season===episode.parentIndex&&e.episode===episode.index);if(!desired)continue;
      const mapping=receipt.entries[`${desired.season}:${desired.episode}`];if(!mapping)continue;
      if(!episode.Media?.some((m:any)=>m.Part?.some((part:any)=>part.file===join(folder,mapping.relativePath))))throw new Error('Plex custom slot matched a different file');
      if(!receipt.metadataVersion||episode.title!==desired.title||(episode.summary||'')!==(desired.summary||''))await updateMetadata(section,String(episode.ratingKey),4,{title:desired.title,summary:desired.summary||''},signal);updated++;
    }
    if(updated<linked){p.status='applying';p.message=`Plex has scanned ${updated} of ${linked} linked entries`;return;}
    const verifiedShow=(await plex(`/library/metadata/${show.ratingKey}`,signal)).MediaContainer?.Metadata?.[0];
    const verifiedSeasons=(await plex(`/library/metadata/${show.ratingKey}/children`,signal)).MediaContainer?.Metadata||[];
    const verifiedEpisodes=(await plex(`/library/metadata/${show.ratingKey}/allLeaves`,signal)).MediaContainer?.Metadata||[];
    if(verifiedShow?.title!==p.title||verifiedShow?.summary!==p.summary
      ||p.seasons.some(s=>seasons.some((existing:any)=>existing.index===s.number)&&!verifiedSeasons.some((v:any)=>v.index===s.number&&v.title===s.title))
      ||p.entries.some(e=>receipt.entries[`${e.season}:${e.episode}`]&&!verifiedEpisodes.some((v:any)=>v.parentIndex===e.season&&v.index===e.episode&&v.title===e.title)))throw new Error('Plex did not retain the requested custom metadata; it will be retried');
    receipt.metadataVersion=version;await atomicJson(receiptPath,receipt);
  }
  p.status=waiting?'pending':'complete';p.message=`${linked}/${p.entries.length} entries in the additional Plex view${waiting?`; ${waiting} awaiting normal media`:''}`;
}
