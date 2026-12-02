import { expect, test } from 'bun:test';

test('completed manifest rows clear durably without altering media, transfers or an ongoing conversation', async () => {
  const child = Bun.spawn([process.execPath, 'tests/fixtures/manifest-dismissal-run.ts'], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ status, error }).toEqual({ status: 0, error: '' });
  expect(output).toContain('PASS: durable manifest dismissal');
}, 10_000);
