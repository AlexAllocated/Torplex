import { expect, test } from 'bun:test';

test('native Codex acquisition preserves steering, completion, replay and restart boundaries without paid calls', async () => {
  const child = Bun.spawn([process.execPath, 'tests/fixtures/codex-acquisition-run.ts'], { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' });
  const [output, error, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, error }).toEqual({ status: 0, error: '' });
  expect(output).toContain('PASS: native Codex acquisition boundaries');
}, 20_000);
