import { json } from '@sveltejs/kit';
import { dashboardAccess } from '#lib/server/auth';
import { conversationView, sendConversationMessage, stopConversation, setConversationFastMode } from '#lib/server/conversation-store';
import { pauseIngestRequest, startIngestWorker } from '#lib/server/ingest-worker';

export async function GET({cookies}) {
  const access=dashboardAccess(cookies);if(!access.ok)return json({error:access.error},{status:access.status});
  return json({conversation:await conversationView()},{headers:{'cache-control':'no-store'}});
}
export async function POST({cookies,request}) {
  const access=dashboardAccess(cookies);if(!access.ok)return json({error:access.error},{status:access.status});
  const body=await request.json().catch(()=>null);
  try {
    if(body?.action==='settings') {
      await setConversationFastMode(body.fastMode);
    } else if(body?.action==='stop') {
      const id=await stopConversation();if(id)await pauseIngestRequest(id);
    } else {
      const message=body?.action==='resume'?'Continue where you left off.':body?.message;
      if(typeof message!=='string')throw new Error('A message is required');
      await sendConversationMessage(message,body?.approved===true,body?.clientMessageId);
      startIngestWorker();
    }
    return json({conversation:await conversationView()},{status:202,headers:{'cache-control':'no-store'}});
  } catch(error) {return json({error:error instanceof Error?error.message:String(error)},{status:400});}
}
