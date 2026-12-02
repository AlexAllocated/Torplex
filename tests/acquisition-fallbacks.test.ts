import { expect, test } from 'bun:test';

test('approved fallbacks preserve scope, user controls, progress windows, and once-only recovery without AI', async () => {
  const proc=Bun.spawn([process.execPath,'tests/fixtures/acquisition-fallbacks-run.ts'],{cwd:process.cwd(),stdout:'pipe',stderr:'pipe'});
  const [out,err,status]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
  expect({status,err}).toEqual({status:0,err:''});
  expect(out).toContain('PASS: deterministic approved fallback boundaries');
},30_000);
