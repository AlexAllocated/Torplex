import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root=await mkdtemp(join(tmpdir(),'torplex-ai-budget-'));process.env.BATCH_DIR=root;process.env.TORPLEX_INGEST_WORKER='false';
let calls=0;let catalogCalls=0;
mock.module('../../src/lib/server/torrent-search',()=>({collectIngestSearchDiagnostics:()=>[],searchSourcesFingerprint:()=>'test',collectIngestListings:async()=>[],reviewIngestListings:async()=>{throw new Error('Unexpected paid call');},resolveIngestRequest:async()=>{calls++;return {works:[],qualityProfile:{},unresolvedCriteria:[]};},discoverIngestSources:async()=>[]}));
mock.module('../../src/lib/server/ingest-catalog',()=>({buildIngestCatalog:async()=>{catalogCalls++;throw new Error('Temporary guide outage');}}));
mock.module('../../src/lib/server/library-inventory',()=>({loadLibraryInventory:async()=>({items:[],warnings:[]})}));
mock.module('../../src/lib/server/batch',()=>({root,buildStatus:async()=>({items:[],generatedAt:new Date().toISOString()}),prepareIngestProbeSource:async()=>{throw new Error('Unexpected probe');},enqueueIngestSource:async()=>{},inspectIngestSource:async()=>{}}));
try {
 const {createIngestRequest,listIngestRequests,updateIngestRequest}=await import('../../src/lib/server/ingest-store');
 const {runIngestRequestOnce}=await import('../../src/lib/server/ingest-worker');const signal=new AbortController().signal;
 const r=await createIngestRequest('Example Show'); delete r.agent; await updateIngestRequest(r.id,current=>{delete current.agent;});
 await assert.rejects(runIngestRequestOnce(r,signal),/guide outage/);
 await assert.rejects(runIngestRequestOnce((await listIngestRequests())[0],signal),/guide outage/);
 assert.equal(calls,1);assert.equal(catalogCalls,2);
 await updateIngestRequest(r.id,r=>{delete r.outline;});
 await assert.rejects(runIngestRequestOnce((await listIngestRequests())[0],signal),/Automatic AI retries are disabled/);
 assert.equal(calls,1);
 console.log('PASS: saved planning output avoids paid retry loops, including crash recovery');
} finally {await rm(root,{recursive:true,force:true});}
