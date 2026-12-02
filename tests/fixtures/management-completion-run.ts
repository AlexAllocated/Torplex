import { expect } from 'bun:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root=await mkdtemp(join(tmpdir(),'torplex-management-finish-'));
process.env.BATCH_DIR=root;
const {executeAcquisitionTool}=await import('../../src/lib/server/acquisition-tools');
const {newAgentJournal,newAgentSummary}=await import('../../src/lib/server/acquisition-agent-model');
const {listIngestRequests}=await import('../../src/lib/server/ingest-store');
const {validateToolArguments}=await import('../../src/lib/server/acquisition-tool-specs');
const request:any={id:'ingest-management-finish',status:'working',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),prompt:'Correct the watchthrough metadata',approvedAt:new Date().toISOString(),works:[{id:'unfinished',title:'Other Show',type:'show',year:2020,requiredSeasons:[1],catalogComplete:true,units:[{key:'S01E01',title:'Pilot',status:'missing'}]}],sources:[],presentations:[],progress:[],rejectedSources:[],agent:{...newAgentSummary(),status:'running'}};
await writeFile(join(root,'ingest-requests.json'),JSON.stringify({version:1,requests:[request]}));
const journal=newAgentJournal();journal.turnId='current-management-turn';
journal.calls['read-after']={name:'plex_request',arguments:'{}',turnId:journal.turnId,result:{status:200,body:{MediaContainer:{Metadata:[{ratingKey:'11',index:2,title:'Correct title'}]}}}};
journal.calls['old-read']={...journal.calls['read-after'],turnId:'old-turn'};
journal.calls['failed-read']={...journal.calls['read-after'],result:{error:'Plex unavailable'}};
const ctx={request,journal,signal:new AbortController().signal,progress:async()=>{}};
try{
 for(const verifiedCallIds of [[],['old-read'],['failed-read'],['nonexistent']])await expect(executeAcquisitionTool('finish_management',{summary:'Changed metadata',verifiedCallIds,unresolved:[]},ctx)).rejects.toThrow();
 const result=await executeAcquisitionTool('finish_management',{summary:'Corrected the watchthrough and verified its metadata.',verifiedCallIds:['read-after'],unresolved:[]},ctx);
 expect(result.finished).toBe(true);expect(result.management).toBe(true);expect(result.acquisitionGapsUnchanged).toBe(1);
 const saved=(await listIngestRequests())[0];expect(saved.works[0].units[0].status).toBe('missing');expect(saved.agent!.status).toBe('complete');expect(saved.agent!.manifestSealed).toBe(false);
 request.agent.status='running';await expect(executeAcquisitionTool('finish',{summary:'Pretend all acquired'},ctx)).rejects.toThrow();
 validateToolArguments('plex_request',{method:'GET',path:'/library/metadata/11',query:[],reason:'Verify existing watchthrough metadata'});
 console.log('PASS: management completes with current-turn evidence while acquisition coverage remains enforced');
}finally{await rm(root,{recursive:true,force:true});}
