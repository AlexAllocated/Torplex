import { expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexClient } from '../src/lib/server/codex-client';

const options = { command: [process.execPath, '--no-env-file', join(process.cwd(), 'tests/fixtures/codex-app-server.ts')], socket: '' };

test('Codex JSONL transport streams split frames, correlates replies, and denies extra client capabilities', async () => {
  const client = await CodexClient.connect(options);
  try {
    const events: any[] = [];
    client.onNotification(event => events.push(event));
    const [one, two] = await Promise.all([client.request('echo', { number: 1 }), client.request('echo', { number: 2 })]);
    expect(one.params.number).toBe(1); expect(two.params.number).toBe(2);
    await client.request('stream');
    expect(events[0]).toEqual({ method: 'item/agentMessage/delta', params: { itemId: 'one', delta: 'Hello COMPUTER' } });
    expect(await client.request('requestApproval')).toEqual({ denied: true });
  } finally { await client.close(); }
});

test('Codex subprocess does not inherit API, Plex, SSH, or arbitrary service credentials', async () => {
  const names = ['OPENAI_API_KEY', 'PLEX_TOKEN', 'CODEX_API_KEY', 'SSH_AUTH_SOCK', 'UNRELATED_SECRET'];
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) process.env[name] = 'offline-test-sentinel';
  let client: CodexClient | undefined;
  try {
    client = await CodexClient.connect(options);
    expect((await client.request('environment')).credentialsInherited).toBe(false);
  } finally {
    await client?.close();
    for (const name of names) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
  }
});

test('Codex timeout and malformed protocol fail closed without leaving pending calls', async () => {
  const timedOut = await CodexClient.connect(options);
  try {
    await expect(timedOut.request('silence', {}, 40)).rejects.toThrow('did not acknowledge');
    expect((await timedOut.closed).message).toContain('did not acknowledge');
    await expect(timedOut.request('echo')).rejects.toThrow('did not acknowledge');
  } finally { await timedOut.close(); }
  const malformed = await CodexClient.connect(options);
  try {
    await expect(malformed.request('malformed')).rejects.toThrow('invalid protocol');
  } finally { await malformed.close(); }
});

test('Codex uses the same private JSONL protocol over the worker Unix socket', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'torplex-codex-socket-'));
  const socket = join(directory, 'worker.sock');
  const methods: string[] = [];
  const server = createServer(connection => {
    let buffer = '';
    connection.on('data', chunk => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        methods.push(message.method);
        if ('id' in message) connection.write(JSON.stringify({ id: message.id, result: { okay: true } }) + '\n');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  let client: CodexClient | undefined;
  try {
    client = await CodexClient.connect({ socket });
    expect(await client.request('account/read')).toEqual({ okay: true });
    expect(methods).toEqual(['initialize', 'initialized', 'account/read']);
  } finally {
    await client?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
