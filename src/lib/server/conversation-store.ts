import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ensureConversationRequest, listIngestRequests, updateIngestRequest } from './ingest-store';
import { loadAgentJournal } from './acquisition-journal';

export type ConversationMessage = {
  id: string; role: 'user'|'assistant'|'activity'|'system'; content: string; createdAt: string;
  status?: 'pending'|'received'|'streaming'; turnId?: string;
};
export type Conversation = {
  version:1; id:string; requestId?:string; approved:boolean; paused:boolean; fastMode:boolean;
  messages:ConversationMessage[]; status:'idle'|'working'|'paused'|'error'; activity?:string;
};
const initial = ():Conversation => ({version:1,id:'torplex-main',approved:false,paused:false,fastMode:false,messages:[],status:'idle'});
const path = () => join(process.env.BATCH_DIR || '/media/plex/.downloads/torrent-batch','conversation.json');
let chain:Promise<unknown> = Promise.resolve();
async function read():Promise<Conversation> {
  try {
    const conversation = JSON.parse(await readFile(path(),'utf8'));
    return { ...conversation, fastMode: conversation.fastMode === true };
  }
  catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT')return initial(); throw error; }
}
async function change<T>(fn:(conversation:Conversation)=>T|Promise<T>):Promise<T> {
  const task=chain.catch(()=>{}).then(async()=>{
    const c=await read(); const result=await fn(c);
    const dest=path();await mkdir(dirname(dest),{recursive:true});const temp=`${dest}.${randomUUID()}.tmp`;
    await writeFile(temp,JSON.stringify(c),{mode:0o600});await rename(temp,dest);return structuredClone(result);
  });chain=task;return task;
}
export async function loadConversation() {await chain.catch(()=>{});return read();}

/** Saving a preference never supplies user intent or wakes an idle/paused agent. */
export async function setConversationFastMode(fastMode:boolean) {
  if(typeof fastMode!=='boolean')throw new Error('Fast mode must be on or off');
  return change(c=>{c.fastMode=fastMode;return c;});
}

export async function conversationView() {
  const c=await loadConversation();
  const requests=await listIngestRequests();
  const r=c.requestId?requests.find(r=>r.id===c.requestId):requests.find(r=>r.agent&&!r.supersededBy&&r.status!=='cancelled');
  // Existing approvals and downloads survive the UI migration; this read starts no AI work.
  if(r?.approvedAt)c.approved=true;
  if(c.paused||r?.agent?.status==='paused')c.status='paused';
  else if(c.messages.some(m=>m.role==='user'&&m.status==='pending')||r?.agent&&['pending','running'].includes(r.agent.status))c.status='working';
  else c.status='idle';
  c.activity=r?.agent?.activity||c.activity;
  return {...c,messages:c.messages.slice(-300)};
}

export async function sendConversationMessage(content:string,approved:boolean,clientMessageId?:string) {
  content=content.trim();if(!content||content.length>16000)throw new Error('Write a message of 1–16000 characters');
  if(clientMessageId&&!/^[a-zA-Z0-9_-]{1,100}$/.test(clientMessageId))throw new Error('Invalid message identifier');
  await change(async c=>{
    const duplicate=clientMessageId&&c.messages.find(m=>m.id===clientMessageId);
    if(duplicate){if(duplicate.content!==content)throw new Error('Message identifier already used for different content');return;}
    const prior=(await listIngestRequests()).find(r=>r.agent&&!r.supersededBy&&r.status!=='cancelled'&&r.approvedAt);
    if(!c.approved&&!approved&&!prior)throw new Error('Approve automatic downloads for this conversation first');
    const r=await ensureConversationRequest(content,c.id);
    c.approved=true;c.requestId=r.id;c.paused=false;c.status='working';
    if(!c.messages.length&&r.prompt!==content){
      c.messages.push({id:`legacy-${r.id}`,role:'user',content:r.prompt,createdAt:r.createdAt,status:'received'});
      if(r.agent?.activity)c.messages.push({id:`legacy-summary-${r.id}`,role:'assistant',content:r.agent.activity,createdAt:r.updatedAt});
    }
    c.messages.push({id:clientMessageId||randomUUID(),role:'user',content,createdAt:new Date().toISOString(),status:'pending'});
  });
  await wakeConversation();
  return conversationView();
}

/** Only a durable, unconsumed USER message authorizes starting another paid turn. */
export async function wakeConversation() {
  return change(async c=>{
    if(c.paused||!c.requestId)return;
    const journal=await loadAgentJournal(c.requestId);
    const released=new Set(journal.releasedMessageIds||[]);
    const seen=new Set((journal.consumedMessageIds||[]).filter(id=>!released.has(id)));
    // The journal is the durable release intent if a stop interrupted the inbox update.
    for(const message of c.messages)if(message.role==='user'&&released.has(message.id))message.status='pending';
    for(const message of c.messages)if(message.status==='pending'&&seen.has(message.id))message.status='received';
    if(!c.messages.some(m=>m.role==='user'&&m.status==='pending'&&!seen.has(m.id)))return;
    return updateIngestRequest(c.requestId,r=>{
      if(r.status==='cancelled')return;
      if(r.agent&&r.agent.status!=='running') {r.agent.status='pending';delete r.agent.finishedAt;}
      r.status=r.works.length?'working':'planning';r.nextAttemptAt=new Date().toISOString();
    });
  });
}
export async function pendingConversationMessages(requestId:string,seen:string[]) {
  const c=await loadConversation();if(c.paused||c.requestId!==requestId)return [];
  return c.messages.filter(m=>m.role==='user'&&m.status==='pending'&&!seen.includes(m.id));
}
export async function acknowledgeConversationMessages(ids:string[]) {
  if(!ids.length)return;
  await change(c=>{for(const m of c.messages)if(ids.includes(m.id))m.status='received';});
}
export async function releaseConversationMessages(ids:string[]) {
  if(!ids.length)return;
  await change(c=>{for(const message of c.messages)if(message.role==='user'&&ids.includes(message.id))message.status='pending';});
}
export async function appendConversationMessage(requestId:string,message:Omit<ConversationMessage,'createdAt'>) {
  await change(c=>{
    if(c.requestId!==requestId)return;
    const existing=c.messages.find(m=>m.id===message.id);
    const last=c.messages.findLast(m=>m.role!=='activity');
    if(!existing&&message.role==='assistant'&&last?.role==='assistant'&&last.content===message.content){last.status=message.status||'received';return;}
    if(existing)Object.assign(existing,message);else c.messages.push({...message,createdAt:new Date().toISOString()});
    if(message.role==='activity')c.activity=message.content;
  });
}
export async function stopConversation() {
  return change(async c=>{
    // First-load migration can display an existing run before the first chat send.
    // Stop must target that same run without authorizing a new conversation turn.
    if(!c.requestId)c.requestId=(await listIngestRequests()).find(r=>r.agent&&!r.supersededBy&&r.status!=='cancelled')?.id;
    c.paused=true;c.status='paused';c.activity='AI stopped. Queued downloads continue.';return c.requestId;
  });
}
export async function conversationHistory(query:string,offset=0) {
  const c=await loadConversation();const matches=c.messages.filter(m=>m.role!=='activity'&&(!query||m.content.toLowerCase().includes(query.toLowerCase())));
  return {messages:matches.slice(offset,offset+30),total:matches.length,nextOffset:offset+30<matches.length?offset+30:null};
}
