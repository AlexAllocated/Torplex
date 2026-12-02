import { expect, test } from 'bun:test';
test('unfinished-work route settles only related AI, preserves other titles and retries durable cleanup',async()=>{
 const child=Bun.spawn([process.execPath,'tests/fixtures/remove-work-route-run.ts'],{stdout:'pipe',stderr:'pipe'});
 const [output,error,status]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 expect({status,error}).toEqual({status:0,error:''});expect(output).toContain('PASS: scoped unfinished-work removal');
});
