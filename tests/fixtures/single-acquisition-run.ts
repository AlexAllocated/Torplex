import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = await mkdtemp(join(tmpdir(),'torplex-single-'));
process.env.BATCH_DIR=root;
const { createIngestRequest, listIngestRequests, updateIngestRequest, resumeStoredIngestRequest, ActiveAcquisitionError } = await import('../../src/lib/server/ingest-store');
try {
 const results=await Promise.allSettled([createIngestRequest('First request'),createIngestRequest('Second request')]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert(results.some(r=>r.status==='rejected' && r.reason instanceof ActiveAcquisitionError));
 const [first]=await listIngestRequests();
 for(const status of ['planning','working','waiting'] as const){
  await updateIngestRequest(first.id,r=>{r.status=status;});
  await assert.rejects(createIngestRequest('Another request'),ActiveAcquisitionError);
 }
 await updateIngestRequest(first.id,r=>{r.status='paused';});
 const second=await createIngestRequest('Another request');
 await assert.rejects(resumeStoredIngestRequest(first.id),ActiveAcquisitionError);
 await updateIngestRequest(second.id,r=>{r.status='complete';});
 await assert.rejects(resumeStoredIngestRequest(first.id),/explicitly/);
 await resumeStoredIngestRequest(first.id,true);
 assert.equal((await listIngestRequests()).filter(r=>!['complete','paused'].includes(r.status)).length,1);
 console.log('PASS: one active acquisition across concurrent creation and resume');
} finally {await rm(root,{recursive:true,force:true});}
