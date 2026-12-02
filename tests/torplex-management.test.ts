import { expect, test } from 'bun:test';
test('Torplex management withdraws only the selected work and safely removes owned download artifacts', async () => {
  const child = Bun.spawn([process.execPath, 'tests/fixtures/torplex-management-run.ts'], { stdout:'pipe', stderr:'pipe' });
  const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({code,error}).toEqual({code:0,error:''});
  expect(output).toContain('PASS: scoped work withdrawal');
}, 15_000);
