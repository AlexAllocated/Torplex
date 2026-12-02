import {expect,test} from 'bun:test';
test('Responses transport streams GPT-6.1 Sol high and rejects incomplete responses',async()=>{
 const proc=Bun.spawn([process.execPath,'tests/fixtures/conversation-response-run.ts'],{cwd:process.cwd(),stdout:'pipe',stderr:'pipe'});
 const [out,err,status]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
 expect({status,err}).toEqual({status:0,err:''});expect(out).toContain('PASS: GPT-6.1 Sol high');
});
