import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'torplex-conversation-settings-'));
process.env.BATCH_DIR = root;
process.env.AUTH_REQUIRED = '0';
process.env.TORPLEX_INGEST_WORKER = 'false';
globalThis.fetch = (() => { throw new Error('Settings must not make network requests'); }) as unknown as typeof fetch;
let workerStarts = 0;
let workerStops = 0;
mock.module('../../src/lib/server/ingest-worker', () => ({
  startIngestWorker: () => { workerStarts++; },
  pauseIngestRequest: () => { workerStops++; },
}));
const store = await import('../../src/lib/server/conversation-store');
const { listIngestRequests, updateIngestRequest } = await import('../../src/lib/server/ingest-store');
const { GET, POST } = await import('../../src/routes/api/conversation/+server');
const cookies = { get: () => undefined };
const save = (fastMode: unknown) => POST({ cookies, request: new Request('http://localhost/api/conversation', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'settings', fastMode }),
}) } as any);
try {
  assert.equal((await store.loadConversation()).fastMode, false);
  assert.equal((await (await GET({ cookies } as any)).json()).conversation.fastMode, false);
  const fresh = await store.loadConversation();
  const { fastMode: _oldPreference, ...legacy } = fresh;
  await writeFile(join(root, 'conversation.json'), JSON.stringify(legacy));
  assert.equal((await store.loadConversation()).fastMode, false, 'legacy conversations default off');
  assert.equal((await save(true)).status, 202);
  assert.equal((await store.loadConversation()).fastMode, true);
  assert.equal(JSON.parse(await readFile(join(root, 'conversation.json'), 'utf8')).fastMode, true);
  assert.equal((await listIngestRequests()).length, 0, 'changing speed does not create a request');
  assert.equal((await store.loadConversation()).messages.length, 0);

  await store.sendConversationMessage('Handle this existing request', true, 'initial');
  const requestId = (await store.loadConversation()).requestId!;
  for (const status of ['running', 'paused', 'complete'] as const) {
    await updateIngestRequest(requestId, request => { request.agent!.status = status; });
    const beforeRequests = await listIngestRequests();
    const before = await store.loadConversation();
    for (const fastMode of [false, true]) {
      const response = await save(fastMode);
      assert.equal(response.status, 202);
      assert.equal((await response.json()).conversation.fastMode, fastMode);
      assert.deepEqual(await listIngestRequests(), beforeRequests, `settings leave ${status} request untouched`);
      assert.deepEqual(await store.loadConversation(), { ...before, fastMode });
    }
  }
  const beforeInvalid = await store.loadConversation();
  for (const invalid of [undefined, null, 'true', 1, {}]) assert.equal((await save(invalid)).status, 400);
  assert.deepEqual(await store.loadConversation(), beforeInvalid);
  assert.equal(workerStarts, 0, 'settings never start the AI worker');
  assert.equal(workerStops, 0, 'settings never interrupt the AI worker');
  console.log('PASS: conversation settings');
} finally {
  await rm(root, { recursive: true, force: true });
}
