import { sendConversationMessage, conversationView } from '../src/lib/server/conversation-store';
import { listIngestRequests } from '../src/lib/server/ingest-store';
import { runAcquisitionAgent, requestAcquisitionResponse } from '../src/lib/server/acquisition-agent';
import { executeAcquisitionTool } from '../src/lib/server/acquisition-tools';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
if(!process.env.BATCH_DIR?.includes('/operations/conversation-validation-'))throw new Error('Validation requires an isolated operations directory');
if((await listIngestRequests()).length)throw new Error('Use a new isolated validation directory');
await sendConversationMessage('Integration validation: use get_downloads to check Ghostwatch and tell me its current status. Do not search, download, probe, replace, or modify anything. Finish with answer_user.',true,'validation-status');
const request=(await listIngestRequests())[0];const calls:string[]=[];const models:string[]=[];const toolErrors:string[]=[];
await runAcquisitionAgent(request,AbortSignal.timeout(240_000),{
 respond:async(input,signal,onText)=>{const result=await requestAcquisitionResponse(input,signal,onText);models.push(result.model);return result;},
 execute:async(name,args,ctx)=>{calls.push(name);if(!['get_downloads','answer_user','read_conversation'].includes(name))throw new Error('This validation permits read-only download inspection and answering only');try{return await executeAcquisitionTool(name,args,ctx);}catch(error){toolErrors.push(String(error));throw error;}}
});
const conversation=await conversationView();
const proof={model:process.env.TORPLEX_AI_MODEL,reasoning:process.env.TORPLEX_AI_REASONING_EFFORT,models,calls,toolErrors,status:conversation.status,messages:conversation.messages.filter(m=>m.role==='assistant').map(m=>m.content),usage:(await listIngestRequests())[0].agent};
await writeFile(join(process.env.BATCH_DIR,'validation.json'),JSON.stringify(proof,null,2));
console.log(JSON.stringify(proof));
if(toolErrors.length||conversation.status!=='idle'||!calls.includes('get_downloads')||!calls.includes('answer_user')||models.some(model=>model!=='gpt-6.1-sol'))throw new Error('Live conversation validation did not meet its expected contract');
