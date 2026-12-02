import { runAcquisitionAgent } from './acquisition-agent';
import { syncAcquisition, persistAcquisition } from './acquisition-sync';
import { applyPresentation, refreshNormalLibraries } from './acquisition-presentations';
import { listIngestRequests, updateIngestRequest } from './ingest-store';
import type { IngestRequest } from './ingest-model';

export async function runToolAcquisition(request:IngestRequest,signal:AbortSignal){
  if(!request.agent||request.supersededBy)return;
  if(['pending','running'].includes(request.agent.status))await runAcquisitionAgent(request,signal);
  const latest=(await listIngestRequests()).find(r=>r.id===request.id)!;
  if(['paused','cancelled'].includes(latest.status)||signal.aborted)return;
  request=latest;
  const {inventory}=await syncAcquisition(request,signal);
  const units=request.works.flatMap(w=>w.units);
  if(units.some(u=>u.status==='verifying'))await refreshNormalLibraries(signal);
  if(request.agent!.status==='complete'){
    // Failed/removed transfers are explicit gaps. A timer must never start a paid AI run.
    for(const unit of units)if(unit.status==='missing'){
      unit.status='unresolved';unit.unresolvedReason='The selected transfer failed or its media is no longer available. Continue AI research to find a replacement.';
    }
    for(const presentation of request.presentations||[]){
      try{
        await applyPresentation(request,presentation,inventory,signal);
        const blocked=presentation.entries.some(entry=>request.works.find(w=>w.id===entry.workId)?.units.some(u=>u.key===entry.unitKey&&u.status==='unresolved'));
        if(blocked&&presentation.status!=='complete'){presentation.status='blocked';presentation.message='Some source media is unresolved. The ordinary library and available presentation entries are preserved.';}
      }catch(error){if(signal.aborted)throw signal.reason;presentation.status='blocked';presentation.message=error instanceof Error?error.message:String(error);}
    }
  }
  await persistAcquisition(request);
  await updateIngestRequest(request.id,current=>{
    if(['paused','cancelled'].includes(current.status))return;
    const complete=units.filter(u=>u.status==='complete').length;
    const unresolved=units.filter(u=>u.status==='unresolved').length;
    const queued=units.filter(u=>['queued','downloading','verifying'].includes(u.status)).length;
    const presentationPending=current.presentations?.some(p=>['pending','applying'].includes(p.status));
    const problem=unresolved>0||current.agent!.unresolvedCriteria.length>0||current.presentations?.some(p=>p.status==='blocked');
    current.status=current.agent!.status!=='complete'?'working':queued||presentationPending?'working':problem?'settled':'complete';
    current.message=`${complete}/${units.length} in Plex; ${queued} queued, downloading or verifying; ${unresolved} unresolved. ${current.agent!.status==='complete'?'AI research finished; background work makes no AI calls.':'AI research in progress.'}`;
    current.nextAttemptAt=new Date(Date.now()+60_000).toISOString();
  });
}
