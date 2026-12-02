import { expect,test } from 'bun:test';
test('management completion requires verified outcomes without satisfying unrelated acquisition gaps',async()=>{
 const child=Bun.spawn([process.execPath,'tests/fixtures/management-completion-run.ts'],{stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 expect(err).toBe('');expect(code).toBe(0);expect(out).toContain('PASS: management completes');
});
