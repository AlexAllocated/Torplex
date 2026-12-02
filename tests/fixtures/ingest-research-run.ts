import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root=await mkdtemp(join(tmpdir(),'torplex-research-'));process.env.BATCH_DIR=root;
let calls=0,queries=0;
const candidate:any={id:'source',workId:'show',name:'HBC.2015.S01E01.720p',sourceUrl:'magnet:test',provider:'example',seeders:12,sizeBytes:100};
mock.module('../../src/lib/server/torrent-search',()=>({collectIngestSearchDiagnostics:()=>[],searchSourcesFingerprint:()=>'test',
 collectIngestListings:async()=>{queries++;return [candidate];},
 reviewIngestListings:async()=>{calls++;return {summary:'Alias is a plausible match',judgments:[{candidateId:'source',workId:'show',accepted:true,scope:'episode',seasons:[1],episodes:[{season:1,episode:1}],score:95,reason:'Abbreviated title, matching year and episode, healthy reported swarm'}],queries:[{workId:'show',query:'HBC full season'}]};}
}));
try {
 const {createIngestRequest,listIngestRequests,updateIngestRequest}=await import('../../src/lib/server/ingest-store');
 const {researchIngestSources}=await import('../../src/lib/server/ingest-ai-research');
 const {applyResearch}=await import('../../src/lib/server/ingest-research-model');
 const request=await createIngestRequest('Example Show');request.aiResearch={status:'pending',authorizedUntil:new Date(Date.now()+600000).toISOString(),calls:0,candidates:[],judgments:{}};request.works=[{id:'show',title:'Example Show',year:2015,type:'show',requiredSeasons:[1],units:[],catalogComplete:true,searchQuery:'Example Show',notes:''}];
 await researchIngestSources(request,()=>{},new AbortController().signal);
 assert.equal(calls,2);assert.equal(queries,2);assert.equal(request.aiResearch!.status,'complete');
 assert.equal(applyResearch([candidate],request.aiResearch)[0].aiMatch?.score,95);
 await researchIngestSources((await listIngestRequests())[0],()=>{},new AbortController().signal);assert.equal(calls,2);
 await updateIngestRequest(request.id,r=>{r.aiResearch!.status='running';});
 await researchIngestSources((await listIngestRequests())[0],()=>{},new AbortController().signal);assert.equal(calls,2);
 await updateIngestRequest(request.id,r=>{r.aiResearch!.status='pending';r.aiResearch!.authorizedUntil='2000-01-01';});
 await researchIngestSources((await listIngestRequests())[0],()=>{},new AbortController().signal);assert.equal(calls,2);
 console.log('PASS: AI compares real listings, refines searches once, persists judgments, and never spends on recovery or periodic retries');
} finally {await rm(root,{recursive:true,force:true});}
