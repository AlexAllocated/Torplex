import { afterEach, expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openCodexToolSession } from '../src/lib/server/codex-broker';

let root: string | undefined;
let session: Awaited<ReturnType<typeof openCodexToolSession>> | undefined;
const oldSocket = process.env.TORPLEX_CODEX_BROKER_SOCKET;

async function setup(call: (name: string, args: any, id: string) => Promise<unknown> = async () => ({ found: true })) {
  root = await mkdtemp(join(tmpdir(), 'torplex-broker-'));
  process.env.TORPLEX_CODEX_BROKER_SOCKET = join(root, 'broker.sock');
  session = await openCodexToolSession({ requestId: 'active-request', call });
  return process.env.TORPLEX_CODEX_BROKER_SOCKET;
}

afterEach(async () => {
  await session?.close();
  session = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  if (oldSocket === undefined) delete process.env.TORPLEX_CODEX_BROKER_SOCKET;
  else process.env.TORPLEX_CODEX_BROKER_SOCKET = oldSocket;
});

function request(path: string, body?: unknown, overrides: Record<string, unknown> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ socketPath: process.env.TORPLEX_CODEX_BROKER_SOCKET, path, method: raw === undefined ? 'GET' : 'POST', headers: raw === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) }, ...overrides }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(raw);
  });
}

test('broker binds only the Unix socket, restricts its permissions, and publishes existing scoped tools', async () => {
  const socket = await setup();
  expect((await stat(socket)).mode & 0o777).toBe(0o660);
  const one = await request('/tools?name=get_state');
  expect(one.status).toBe(200);
  expect(one.body.tools.map((tool: any) => tool.name)).toEqual(['get_state']);
  expect(one.body.tools[0].parameters.additionalProperties).toBe(false);
  const all = await request('/tools');
  expect(all.body.tools.some((tool: any) => tool.name === 'queue_source')).toBe(true);
  expect(all.body.tools.some((tool: any) => ['exec', 'shell', 'read_file'].includes(tool.name))).toBe(false);
  await expect(openCodexToolSession({ requestId: 'second', call: async () => null })).rejects.toThrow('already active');
});

test('broker rejects unscoped routes, request selectors, extra fields, and schema violations before execution', async () => {
  let calls = 0;
  await setup(async () => { calls++; return {}; });
  const valid = { name: 'get_state', arguments: { query: null }, id: 'read-1' };
  for (const [path, body, status] of [
    ['/exec', { command: 'id' }, 404],
    ['/call?requestId=another', valid, 400],
    ['/call', { ...valid, requestId: 'another' }, 400],
    ['/call', { ...valid, name: 'exec', arguments: {} }, 400],
    ['/call', { ...valid, arguments: { query: null, path: '/etc/shadow' } }, 400],
    ['/call', { ...valid, arguments: {} }, 400],
    ['/call', { ...valid, id: '../other-request' }, 400],
    ['/call', { ...valid, id: '' }, 400],
    ['/call', { ...valid, id: undefined }, 400],
  ] as const) {
    const response = await request(path, body);
    expect(response.status).toBe(status);
    expect(response.body.ok).toBe(false);
  }
  expect((await request('/tools?name=get_state&name=exec')).status).toBe(400);
  expect((await request('/tools?requestId=another')).status).toBe(400);
  expect((await request('/tools?name=exec')).status).toBe(404);
  expect((await request('/call')).status).toBe(405);
  expect((await request('/call', valid, { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
  expect((await request('/call', { ...valid, arguments: { query: 'x'.repeat(1024 * 1024) } })).status).toBe(413);
  expect(calls).toBe(0);
});

test('stable IDs and duplicate calls pass unchanged to the durable executor', async () => {
  const ids: string[] = [];
  const saved = new Map<string, unknown>();
  let executions = 0;
  await setup(async (name, args, id) => {
    expect(name).toBe('get_state');
    expect(args).toEqual({ query: null });
    ids.push(id);
    if (!saved.has(id)) saved.set(id, { sequence: ++executions });
    return saved.get(id);
  });
  const body = { name: 'get_state', arguments: { query: null }, id: 'stable-call:1' };
  const first = await request('/call', body);
  const repeated = await request('/call', body);
  const fresh = await request('/call', { ...body, id: 'fresh-call:2' });
  expect(first.body).toEqual({ ok: true, id: body.id, result: { sequence: 1 } });
  expect(repeated.body).toEqual(first.body);
  expect(fresh.body.result).toEqual({ sequence: 2 });
  expect(ids).toEqual(['stable-call:1', 'stable-call:1', 'fresh-call:2']);
  expect(executions).toBe(2);
});

test('close is idempotent, removes the endpoint, and allows a later acquisition session', async () => {
  const path = await setup();
  await session!.close();
  await session!.close();
  await expect(stat(path)).rejects.toThrow();
  await expect(request('/tools')).rejects.toThrow();
  session = await openCodexToolSession({ requestId: 'next-request', call: async () => 'next' });
  expect((await request('/call', { name: 'get_state', arguments: { query: null }, id: 'next' })).body.result).toBe('next');
});

test('opening a broker never removes regular files or symlinks at its configured path', async () => {
  root = await mkdtemp(join(tmpdir(), 'torplex-broker-file-'));
  const path = join(root, 'existing');
  await writeFile(path, 'preserve me');
  process.env.TORPLEX_CODEX_BROKER_SOCKET = path;
  await expect(openCodexToolSession({ requestId: 'one', call: async () => null })).rejects.toThrow('unexpected');
  expect(await readFile(path, 'utf8')).toBe('preserve me');
  // The failed open releases its singleton reservation.
  process.env.TORPLEX_CODEX_BROKER_SOCKET = join(root, 'working.sock');
  session = await openCodexToolSession({ requestId: 'two', call: async () => null });
});

async function cli(args: string[], stdin = '') {
  const child = Bun.spawn(['python3', 'ops/codex/torplex', ...args], { cwd: process.cwd(), env: { ...process.env }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  child.stdin.write(stdin);
  child.stdin.end();
  const [output, error, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(error).toBe('');
  return { status, body: JSON.parse(output) };
}

test('CLI discovers schemas, reads stdin arguments, preserves IDs, and reports rejection as JSON with a failing exit', async () => {
  await setup(async (name, args, id) => ({ name, args, id }));
  const tools = await cli(['tools', 'get_state']);
  expect(tools.status).toBe(0);
  expect(tools.body.tools[0].name).toBe('get_state');
  const explicit = await cli(['call', 'get_state', '-', '--id', 'human-test-1'], '{"query":null}');
  expect(explicit.status).toBe(0);
  expect(explicit.body).toEqual({ ok: true, id: 'human-test-1', result: { name: 'get_state', args: { query: null }, id: 'human-test-1' } });
  const first = await cli(['call', 'get_state', '{"query":null}']);
  const next = await cli(['call', 'get_state', '{"query":null}']);
  expect(first.body.id).toStartWith('cli-');
  expect(first.body.id).not.toBe(next.body.id);
  const rejected = await cli(['call', 'exec', '{"command":"id"}', '--id', 'rejected-1']);
  expect(rejected.status).toBe(1);
  expect(rejected.body.id).toBe('rejected-1');
  expect(rejected.body.error).toContain('Unknown tool');
  const invalid = await cli(['call', 'get_state', '{', '--id', 'invalid-1']);
  expect(invalid.status).toBe(1);
  expect(invalid.body.id).toBe('invalid-1');
  await session!.close();
  const closed = await cli(['call', 'get_state', '{"query":null}', '--id', 'closed-1']);
  expect(closed.status).toBe(1);
  expect(closed.body.id).toBe('closed-1');
});
