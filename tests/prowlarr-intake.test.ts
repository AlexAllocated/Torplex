import { expect, test } from 'bun:test';

test('Prowlarr results can be inspected and queued for approved catalog gaps without leaking credentials', async () => {
  const child = Bun.spawn([process.execPath, 'tests/fixtures/prowlarr-intake-run.ts'], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ status, error }).toEqual({ status: 0, error: '' });
  expect(output).toContain('PASS: Prowlarr search to approved intake');
}, 15_000);
