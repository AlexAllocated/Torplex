import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=await mkdtemp(join(tmpdir(),'torplex-conversation-'));
process.env.BATCH_DIR=root;process.env.TORPLEX_INGEST_WORKER='false';
const {sendConversationMessage,loadConversation,conversationView,stopConversation,wakeConversation}=await import('../../src/lib/server/conversation-store');
const {listIngestRequests,updateIngestRequest}=await import('../../src/lib/server/ingest-store');
const {runAcquisitionAgent,acquisitionModelHistory}=await import('../../src/lib/server/acquisition-agent');
const {loadAgentJournal,saveAgentJournal}=await import('../../src/lib/server/acquisition-journal');
const {executeAcquisitionTool}=await import('../../src/lib/server/acquisition-tools');
let answerCount=0;
const response=(text:string)=>({output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]},{type:'function_call',call_id:`answer-${answerCount++}`,name:'answer_user',arguments:JSON.stringify({answer:text,reason:'The user requested only an informational response'})}]});
const call=(id:string,name='get_state')=>({type:'function_call',call_id:id,name,arguments:'{"query":null}'});
try{
 await assert.rejects(sendConversationMessage('Find something',false,'first'),'approval is required');
 await sendConversationMessage('Find something',true,'first');
 await sendConversationMessage('Find something',true,'first');
 assert.equal((await loadConversation()).messages.filter(m=>m.role==='user').length,1);
 let request=(await listIngestRequests())[0];let rounds=0;let executed=0;
 await runAcquisitionAgent(request,new AbortController().signal,{
  respond:async(history,_signal,onText)=>{
   rounds++;
   if(rounds===1){await sendConversationMessage('Actually just explain how this works',false,'steer-one');return {output:[call('stale-action')]};}
   assert(history.some(m=>m.role==='user'&&m.content==='Actually just explain how this works'));
   assert(JSON.parse(history.find(m=>m.type==='function_call_output'&&m.call_id==='stale-action').output).superseded);
   await onText?.('Here is how');assert((await loadConversation()).messages.some(m=>m.status==='streaming'));
   return response('Here is how the downloads work.');
  },execute:async(name,args,ctx)=>{if(name==='answer_user')return executeAcquisitionTool(name,args,ctx);executed++;return {};}
 });
 assert.equal(executed,0,'steer before dispatch prevents stale side effects');
 assert.equal((await conversationView()).status,'idle');
 assert((await loadConversation()).messages.some(m=>m.role==='assistant'&&m.content==='Here is how the downloads work.'));
 assert((await loadConversation()).messages.filter(m=>m.role==='user').every(m=>m.status==='received'));
 // A second message steers between tools, preserving the committed first result.
 await sendConversationMessage('Check my downloads',false,'second');request=(await listIngestRequests())[0];rounds=0;executed=0;
 await runAcquisitionAgent(request,new AbortController().signal,{
  respond:async(history)=>{
   if(rounds++===0)return {output:[call('first-check'),call('stale-second')]};
   assert(history.some(m=>m.role==='user'&&m.content==='Keep the current download'));
   assert.deepEqual(JSON.parse(history.find(m=>m.type==='function_call_output'&&m.call_id==='first-check').output),{measured:true});
   assert(JSON.parse(history.find(m=>m.type==='function_call_output'&&m.call_id==='stale-second').output).superseded);
   return response('I kept it running.');
  },execute:async(name,args,ctx)=>{if(name==='answer_user')return executeAcquisitionTool(name,args,ctx);executed++;await sendConversationMessage('Keep the current download',false,'steer-two');return {measured:true};}
 });
 assert.equal(executed,1);assert.equal((await listIngestRequests()).length,1,'same workspace across turns');
 // An interrupted model call stays paused after restart; only user input resumes it.
 const journal=await loadAgentJournal(request.id);journal.inFlight=true;journal.runStatus='running';await saveAgentJournal(request.id,journal);
 await updateIngestRequest(request.id,r=>{r.agent!.status='running';r.status='working';});request=(await listIngestRequests())[0];
 await runAcquisitionAgent(request,new AbortController().signal,{respond:async()=>{throw new Error('No paid retry allowed');}});
 assert.equal((await conversationView()).status,'paused');await wakeConversation();assert.equal((await listIngestRequests())[0].agent!.status,'paused');
 await sendConversationMessage('Continue',false,'resume');request=(await listIngestRequests())[0];
 await runAcquisitionAgent(request,new AbortController().signal,{respond:async()=>response('Resumed with saved history.')});
 assert.equal((await conversationView()).status,'idle');
 // Stop does not delete work or authorize background model calls.
 await stopConversation();await wakeConversation();assert.equal((await conversationView()).status,'paused');
 // Compaction retains steering, even when older tool exchanges are omitted.
 const history:any[]=[{role:'user',content:'First request'}];
 for(let n=0;n<30;n++){history.push({role:'user',content:`Preference ${n}`},call(`fold-${n}`),{type:'function_call_output',call_id:`fold-${n}`,output:'x'.repeat(5000)});}
 const folded=acquisitionModelHistory({...request,works:[]},{...journal,history});
 for(let n=0;n<30;n++)assert(folded.some(m=>m.role==='user'&&m.content===`Preference ${n}`));
 console.log('PASS: persistent conversation, idempotent send, live steering, streaming, safe restart, stop, preserved preferences');
}finally{await rm(root,{recursive:true,force:true});}
