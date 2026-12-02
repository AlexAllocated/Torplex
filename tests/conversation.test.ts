import {expect,test} from 'bun:test';
test('one conversation steers active work and survives retries and restarts',async()=>{
 const proc=Bun.spawn([process.execPath,'tests/fixtures/conversation-run.ts'],{cwd:process.cwd(),stdout:'pipe',stderr:'pipe'});
 const [out,err,status]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
 expect({status,err}).toEqual({status:0,err:''});expect(out).toContain('PASS: persistent conversation');
});
