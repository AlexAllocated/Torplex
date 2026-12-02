import {strict as assert} from 'node:assert';
process.env.OPENAI_API_KEY='test-only-not-a-real-key';
process.env.TORPLEX_AI_MODEL='gpt-6.1-sol';process.env.TORPLEX_AI_REASONING_EFFORT='high';
const {requestAcquisitionResponse}=await import('../../src/lib/server/acquisition-agent');
const original=globalThis.fetch;let requestBody:any;
const result={status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Hello there'}]}],usage:{input_tokens:1,output_tokens:2}};
try{
 globalThis.fetch=(async(_url:any,init:any)=>{
  requestBody=JSON.parse(init.body);
  const data=[{type:'response.output_text.delta',delta:'Hello'},{type:'response.output_text.delta',delta:' there'},{type:'response.completed',response:result}].map(event=>`data: ${JSON.stringify(event)}\n\n`).join('');
  const bytes=new TextEncoder().encode(data);
  return new Response(new ReadableStream({start(controller){for(let i=0;i<bytes.length;i+=7)controller.enqueue(bytes.slice(i,i+7));controller.close();}}),{headers:{'content-type':'text/event-stream'}});
 }) as unknown as typeof fetch;
 const updates:string[]=[];const received=await requestAcquisitionResponse([{role:'user',content:'Hello'}],new AbortController().signal,async text=>{updates.push(text);});
 assert.equal(requestBody.model,'gpt-6.1-sol');assert.equal(requestBody.reasoning.effort,'high');assert.equal(requestBody.stream,true);
 assert.deepEqual(received,result);assert.equal(updates.at(-1),'Hello there');
 globalThis.fetch=(async()=>new Response('data: {"type":"response.output_text.delta","delta":"Partial"}\n\n',{headers:{'content-type':'text/event-stream'}})) as unknown as typeof fetch;
 await assert.rejects(requestAcquisitionResponse([],new AbortController().signal),/interrupted/);
 console.log('PASS: GPT-6.1 Sol high configuration, split SSE framing, streamed text, incomplete stream fails closed');
}finally{globalThis.fetch=original;}
