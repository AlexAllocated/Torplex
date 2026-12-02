import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadLibraryInventory } from './library-inventory';
import { reconcileIngest } from './ingest-reconcile';
import { updateIngestRequest } from './ingest-store';
import type { IngestRequest } from './ingest-model';
export const acquisitionRoot = () => process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch';
export async function readJsonFile(path:string,fallback:any) {
  try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return fallback;throw error;}
}
export async function syncAcquisition(request:IngestRequest,signal:AbortSignal,options:{refreshInventory?:boolean}={}) {
  let [inventory,manifest,state]=await Promise.all([loadLibraryInventory(signal,request.qualityProfile,{refresh:options.refreshInventory}),readJsonFile(join(acquisitionRoot(),'manifest.json'),{items:[]}),readJsonFile(join(acquisitionRoot(),'state.json'),{items:{}})]);
  if(inventory.warnings.length)throw new Error(`Library verification unavailable: ${inventory.warnings.join('; ')}`);
  for(const item of manifest.items){
    if(!item.ingest||state.items[item.id]?.status!=='completed'||item.organize?.strategy!=='routeFiles')continue;
    for(const file of item.organize.files.filter((file:any)=>/\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i.test(file.relativeDestination))){
      try{await access(join(item.destination.path,file.relativeDestination));}catch{state.items[item.id]={...state.items[item.id],status:'failed'};}
    }
  }
  const previouslyComplete = new Set(request.works.flatMap(work=>work.units.filter(unit=>unit.status==='complete').map(unit=>`${work.id}:${unit.key}`)));
  const verified = structuredClone(request);
  reconcileIngest(verified,inventory.items,manifest.items,state.items);
  if(inventory.cached && verified.works.some(work=>work.units.some(unit=>unit.status==='complete'&&!previouslyComplete.has(`${work.id}:${unit.key}`)))) {
    // A cached positive is a hint, never the evidence for newly completing a unit.
    inventory=await loadLibraryInventory(signal,request.qualityProfile,{refresh:true});
    if(inventory.warnings.length)throw new Error(`Library verification unavailable: ${inventory.warnings.join('; ')}`);
    reconcileIngest(verified,inventory.items,manifest.items,state.items);
  }
  signal.throwIfAborted();
  // Apply only verified state. A failed fresh scan must not leave cached completion
  // claims on the live object for the agent's next checkpoint to persist.
  for(const work of request.works)work.units=verified.works.find(entry=>entry.id===work.id)!.units;
  request.sources=verified.sources;
  await persistAcquisition(request);
  return {inventory:inventory.items,manifest,state};
}
export async function persistAcquisition(request:IngestRequest) {
  return updateIngestRequest(request.id,current=>{
    current.works=request.works;current.sources=request.sources;current.presentations=request.presentations;
    current.catalogUpdatedAt=request.catalogUpdatedAt;current.qualityProfile=request.qualityProfile;
    current.agent=request.agent;current.parentRequestId=request.parentRequestId;
    current.conversationId ||= request.conversationId;
    if(request.adoptedRequestIds?.length)current.adoptedRequestIds=[...new Set([...(current.adoptedRequestIds||[]),...request.adoptedRequestIds])];
    if(current.status==='planning' && current.works.length)current.status='working';
  });
}
