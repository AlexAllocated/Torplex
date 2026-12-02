import { strict as assert } from 'node:assert';
import { mock } from 'bun:test';
const events:string[]=[];
let allowed=true, idle=true, cleanupFails=false, withdrawn=false;
const matching:any={id:'ingest-matching',status:'working',agent:{status:'running'},works:[{id:'target',type:'show',title:'Halloween Baking Championship',year:2015},{id:'keep',type:'movie',title:'Keep Me',year:2020}]};
const unrelated:any={id:'ingest-unrelated',status:'working',agent:{status:'running'},works:[{id:'other',type:'show',title:'Other Show',year:2021}]};
let current='ingest-matching';
mock.module('../../src/lib/server/auth',()=>({dashboardAccess:()=>allowed?{ok:true}:{ok:false,error:'Unlock',status:401}}));
mock.module('../../src/lib/server/ingest-store',()=>({listIngestRequests:async()=>[matching,unrelated]}));
mock.module('../../src/lib/server/conversation-store',()=>({loadConversation:async()=>({requestId:current}),stopConversation:async()=>{events.push('stop');}}));
mock.module('../../src/lib/server/ingest-worker',()=>({
 holdIngestRequestManagement:(ids:string[])=>{events.push('hold:'+ids.join(','));return ()=>events.push('release');},
 pauseIngestRequest:async(id:string)=>{events.push('pause:'+id);},
 waitForIngestRequestIdle:async(id:string)=>{events.push('idle:'+id);if(!idle)throw new Error('Still stopping');},
}));
mock.module('../../src/lib/server/acquisition-journal',()=>({loadAgentJournal:async()=>({inFlight:false,runStatus:'paused'})}));
const calls:any[]=[];
mock.module('../../src/lib/server/torplex-management',()=>({
 forgetWork:async(args:any,ctx:any)=>{assert(events.includes('idle:ingest-matching')||withdrawn);events.push('forget');calls.push({name:'forget',args,id:ctx.toolCallId});withdrawn=true;matching.works=matching.works.filter((w:any)=>w.id!=='target');return {queueIds:['target-transfer']};},
 removeManagedDownload:async(args:any,ctx:any)=>{events.push('remove');calls.push({name:'remove',args,id:ctx.toolCallId});if(cleanupFails)throw new Error('Runner has not acknowledged yet');return {removed:true,remainingData:false};},
 purgeWorkProbes:async(args:any,ctx:any)=>{events.push('probes');calls.push({name:'probes',args,id:ctx.toolCallId});return {purged:[],skipped:[],mediaPreserved:true};},
}));
const {POST}=await import('../../src/routes/api/ingest/remove-work/+server');
const body={requestId:'ingest-matching',workId:'target',operationId:'unique-removal-0001'};
const post=(value:any=body)=>POST({cookies:{} as any,request:new Request('http://localhost/api/ingest/remove-work',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)})} as any);
allowed=false;assert.equal((await post()).status,401);assert.equal(events.length,0);allowed=true;
assert.equal((await post({...body,operationId:'bad'})).status,400);assert.equal(events.length,0);
assert.equal((await post({...body,requestId:'missing'})).status,404);assert.equal(events.length,0);
idle=false;assert.equal((await post()).status,409);assert(!events.includes('forget'));assert.equal(events.at(-1),'release');assert(matching.works.some((w:any)=>w.id==='target'));
events.length=0;idle=true;cleanupFails=true;
const failed=await post();assert.equal(failed.status,409);assert.equal((await failed.json()).withdrawn,true);assert.deepEqual(events,['hold:ingest-matching','stop','pause:ingest-matching','idle:ingest-matching','forget','remove','probes','release']);
const firstIds=calls.map(c=>c.id);events.length=0;calls.length=0;cleanupFails=false;
const retry=await post();assert.equal(retry.status,200);assert.deepEqual(calls.map(c=>c.id),firstIds);const result=await retry.json();assert.equal(result.plexMediaPreserved,true);assert.equal(result.removedDownloads,1);assert.deepEqual(matching.works.map((w:any)=>w.id),['keep']);assert.deepEqual(unrelated.works.map((w:any)=>w.id),['other']);
// A different active conversation is never stopped by removal of an old title.
matching.works.unshift({id:'target',type:'show',title:'Halloween Baking Championship',year:2015});current='ingest-unrelated';events.length=0;
assert.equal((await post({...body,operationId:'unique-removal-0002'})).status,200);assert(!events.includes('stop'));assert(!events.includes('pause:ingest-unrelated'));
console.log('PASS: scoped unfinished-work removal, idle barrier, retries and unrelated conversation preservation');
