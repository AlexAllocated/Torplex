import { expect, test } from 'bun:test';

test('fast mode persists off by default and never starts or resumes AI work', async () => {
  const child = Bun.spawn([process.execPath, 'tests/fixtures/conversation-settings-run.ts'], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ status, error }).toEqual({ status: 0, error: '' });
  expect(output).toContain('PASS: conversation settings');
});
