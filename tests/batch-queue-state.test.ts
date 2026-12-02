import { expect, test } from 'bun:test';

test('status API distinguishes queued transfers from durable holds and keeps fulfilled intent complete', async () => {
  const child = Bun.spawn([process.execPath, 'tests/fixtures/batch-queue-state-run.ts'], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ status, error }).toEqual({ status: 0, error: '' });
  expect(output).toContain('PASS: batch queue state');
}, 10_000);
