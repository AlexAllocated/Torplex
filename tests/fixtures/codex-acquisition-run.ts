import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexClient, CodexNotification } from '../../src/lib/server/codex-client';

const root = await mkdtemp(join(tmpdir(), 'torplex-native-codex-'));
process.env.TORPLEX_INGEST_WORKER = 'false';
process.env.TORPLEX_AI_MAX_CALLS_PER_TURN = '80';
const inventory = { ...await import('../../src/lib/server/library-inventory') };
mock.module('../../src/lib/server/library-inventory', () => ({ ...inventory, loadLibraryInventory: async () => ({ warnings: [], items: [] }) }));
const { runCodexAcquisition } = await import('../../src/lib/server/codex-acquisition');
const { executeAcquisitionTool } = await import('../../src/lib/server/acquisition-tools');
const { listIngestRequests, updateIngestRequest } = await import('../../src/lib/server/ingest-store');
const { loadAgentJournal, saveAgentJournal } = await import('../../src/lib/server/acquisition-journal');
const conversation = await import('../../src/lib/server/conversation-store');

const current = async () => (await listIngestRequests())[0];
const signal = () => new AbortController().signal;
const answerArgs = { answer: 'Everything is accounted for.', reason: 'This is an informational question without remaining media actions.' };
async function reset(name: string, prompt = 'Explain the current downloads') {
  process.env.BATCH_DIR = join(root, name);
  await mkdir(process.env.BATCH_DIR, { recursive: true });
  await conversation.sendConversationMessage(prompt, true, 'initial');
}

class FakeClient {
  requests: { method: string; params: any }[] = [];
  listener?: (event: CodexNotification) => void;
  turn = 0;
  closedCount = 0;
  error?: unknown;
  resolveClosed!: (error: Error) => void;
  closed = new Promise<Error>(resolve => { this.resolveClosed = resolve; });
  account = 'chatgpt';
  onTurn?: (id: string, params: any) => Promise<void>;
  onSteer?: (params: any) => Promise<void>;
  onNotification(listener: (event: CodexNotification) => void) { this.listener = listener; return () => { this.listener = undefined; }; }
  event(method: string, params: any) { this.listener?.({ method, params: { threadId: 'thread-private', ...params } }); }
  complete(id: string) { this.event('turn/completed', { turn: { id, status: 'completed' } }); }
  async request(method: string, params: any) {
    this.requests.push({ method, params });
    if (method === 'account/read') return { account: { type: this.account } };
    if (method === 'thread/start' || method === 'thread/resume') {
      assert.equal(params.permissions, 'torplex');
      assert.equal(params.sandbox, undefined);
      assert.equal(params.approvalPolicy, 'never');
      assert.equal(params.model, 'gpt-6.1-sol');
      assert.equal(params.config.model_reasoning_effort, 'high');
      return { thread: { id: 'thread-private' } };
    }
    if (method === 'turn/start') {
      const id = `turn-${++this.turn}`;
      setTimeout(() => {
        void this.onTurn?.(id, params).catch(error => { this.error = error; this.resolveClosed(error); });
      }, 0);
      return { turn: { id, status: 'inProgress' } };
    }
    if (method === 'turn/steer') { await this.onSteer?.(params); return { turnId: params.expectedTurnId }; }
    if (method === 'turn/interrupt') { this.event('turn/completed', { turn: { id: params.turnId, status: 'interrupted' } }); return {}; }
    throw new Error(`Unexpected fake RPC ${method}`);
  }
  async close() { this.closedCount++; this.resolveClosed(new Error('fake transport closed')); }
}

function harness(client: FakeClient, execute = executeAcquisitionTool) {
  let call!: (name: string, args: any, id: string) => Promise<unknown>;
  let brokerClosed = 0;
  return {
    call: (name: string, args: any, id: string) => call(name, args, id),
    brokerClosed: () => brokerClosed,
    dependencies: {
      connect: async () => client as unknown as CodexClient,
      broker: async (options: any) => { call = options.call; return { close: async () => { brokerClosed++; } }; },
      execute,
    },
    assertClean: () => { if (client.error) throw client.error; assert.equal(client.closedCount, 1); assert.equal(brokerClosed, 1); },
  };
}

try {
  await reset('stream-resume');
  let executions = 0;
  const client = new FakeClient();
  const run = harness(client, async (...args) => { executions++; return executeAcquisitionTool(...args); });
  client.onTurn = async (id, params) => {
    assert.equal(params.serviceTier, 'default');
    assert(params.input.some((item: any) => item.text.includes('Historical conversation')));
    client.event('item/agentMessage/delta', { itemId: 'message-1', delta: 'Checking the saved state.' });
    client.event('item/completed', { item: { id: 'message-1', type: 'agentMessage', text: 'Checking the saved state.' } });
    const result = await run.call('answer_user', answerArgs, 'answer-1');
    assert.equal((result as any).answered, true);
    assert.deepEqual(await run.call('answer_user', answerArgs, 'answer-1'), result, 'completed calls replay without executing again');
    await assert.rejects(run.call('answer_user', { ...answerArgs, answer: 'Changed' }, 'answer-1'), /different operation/);
    await assert.rejects(run.call('get_state', { query: null }, 'post-finish'), /stopped|complete/);
    client.complete(id);
  };
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', run.dependencies);
  run.assertClean();
  assert.equal(client.requests.find(item => item.method === 'thread/start')?.params.serviceTier, 'default');
  assert.equal(executions, 1);
  assert.equal((await current()).agent!.status, 'complete');
  let saved = await loadAgentJournal((await current()).id);
  assert.equal(saved.history.filter(item => item.role === 'user' && item.content === 'Explain the current downloads').length, 1);
  assert.equal(saved.codex!.threadId, 'thread-private');
  const streamed = (await conversation.loadConversation()).messages.find(message => message.id === 'codex-message-1');
  assert.equal(streamed?.content, 'Checking the saved state.');
  assert.equal(streamed?.status, 'received');

  await conversation.setConversationFastMode(true);
  await conversation.sendConversationMessage('Explain a follow-up detail', false, 'followup');
  const resumedClient = new FakeClient();
  const resumed = harness(resumedClient);
  resumedClient.onTurn = async (id, params) => {
    assert.equal(params.serviceTier, 'priority');
    assert.equal(params.input.length, 1, 'resuming retains Codex conversation without repeating migration context');
    assert.equal(params.input[0].text, 'Explain a follow-up detail');
    assert.deepEqual(await resumed.call('answer_user', answerArgs, 'answer-1'), { answered: true, answer: answerArgs.answer });
    await resumed.call('answer_user', { ...answerArgs, answer: 'The follow-up is answered.' }, 'answer-2');
    resumedClient.complete(id);
  };
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', resumed.dependencies);
  resumed.assertClean();
  assert(resumedClient.requests.some(item => item.method === 'thread/resume' && item.params.threadId === 'thread-private'));
  assert.equal(resumedClient.requests.find(item => item.method === 'thread/resume')?.params.serviceTier, 'priority');
  assert(!resumedClient.requests.some(item => item.method === 'thread/start'));

  await conversation.setConversationFastMode(false);
  await conversation.sendConversationMessage('Continue at normal speed', false, 'normal-speed');
  const normalClient = new FakeClient();
  const normal = harness(normalClient);
  normalClient.onTurn = async (id, params) => {
    assert.equal(params.serviceTier, 'default', 'off clears a previously fast native thread');
    await normal.call('answer_user', answerArgs, 'normal-speed-answer');
    normalClient.complete(id);
  };
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', normal.dependencies);
  normal.assertClean();
  assert.equal(normalClient.requests.find(item => item.method === 'thread/resume')?.params.serviceTier, 'default');

  await reset('steering');
  let staleActions = 0;
  const steerClient = new FakeClient();
  const steering = harness(steerClient, async (name, args, ctx) => {
    if (name === 'get_state') staleActions++;
    return executeAcquisitionTool(name, args, ctx);
  });
  steerClient.onSteer = async params => {
    assert.equal(params.expectedTurnId, 'turn-1');
    assert.equal(params.input[0].text, 'Explain it instead of changing downloads');
  };
  steerClient.onTurn = async id => {
    await conversation.sendConversationMessage('Explain it instead of changing downloads', false, 'steer');
    const suppressed = await steering.call('get_state', { query: null }, 'stale-action');
    assert.equal((suppressed as any).superseded, true);
    await steering.call('answer_user', answerArgs, 'steered-answer');
    steerClient.complete(id);
  };
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', steering.dependencies);
  steering.assertClean();
  assert.equal(staleActions, 0);
  assert.equal(steerClient.requests.filter(item => item.method === 'turn/steer').length, 1);
  assert.equal((await conversation.loadConversation()).messages.find(message => message.id === 'steer')?.status, 'received');

  await reset('completed-steer-race');
  const raceClient = new FakeClient();
  let racedActions = 0;
  const raced = harness(raceClient, async (name, args, ctx) => {
    if (name === 'get_state') racedActions++;
    return executeAcquisitionTool(name, args, ctx);
  });
  raceClient.onSteer = async params => {
    raceClient.complete(params.expectedTurnId);
    throw new Error('The native turn already completed');
  };
  raceClient.onTurn = async id => {
    if (raceClient.turn === 1) {
      await conversation.sendConversationMessage('Handle this newly arriving clarification', false, 'race-steer');
      await assert.rejects(raced.call('get_state', { query: null }, 'late-background-action'), /turn|stopped|complete/i);
    } else {
      await raced.call('answer_user', answerArgs, 'race-answer');
      raceClient.complete(id);
    }
  };
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', raced.dependencies);
  raced.assertClean();
  assert.equal(racedActions, 0, 'completed turns cannot dispatch background media operations');
  assert.equal(raceClient.turn, 2, 'completion-racing steer continues as the next authorized turn');
  assert.equal((await current()).agent!.status, 'complete');
  assert.equal((await conversation.loadConversation()).messages.find(message => message.id === 'race-steer')?.status, 'received');

  await reset('terminal-authority', 'Acquire the whole example series');
  const terminalClient = new FakeClient();
  const terminal = harness(terminalClient);
  terminalClient.onTurn = async (id, params) => {
    assert.equal(params.serviceTier, terminalClient.turn === 2 ? 'priority' : 'default', 'each native continuation reads the latest preference');
    await conversation.setConversationFastMode(terminalClient.turn === 1);
    if (terminalClient.turn === 1) {
      const result = await terminal.call('finish', { summary: 'Done without a manifest' }, 'invalid-finish');
      assert.match((result as any).error, /Seal/);
      terminalClient.event('item/completed', { item: { id: 'false-final', type: 'agentMessage', text: 'Everything is done.' } });
    }
    terminalClient.complete(id);
  };
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', terminal.dependencies);
  terminal.assertClean();
  assert.equal(terminalClient.turn, 3, 'unconfirmed final messages have bounded continuation');
  assert(!terminalClient.requests.some(item => ['turn/steer', 'turn/interrupt', 'turn/settings/update'].includes(item.method)), 'changing speed never mutates or restarts the running turn');
  assert.equal((await current()).agent!.status, 'paused');
  assert.equal((await current()).agent!.manifestSealed, false);
  await conversation.wakeConversation();
  assert.equal((await current()).agent!.status, 'paused', 'no timed paid retry after unconfirmed completion');

  await reset('wrong-auth');
  const authClient = new FakeClient();
  authClient.account = 'apiKey';
  const auth = harness(authClient);
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', auth.dependencies);
  assert.equal(authClient.requests.filter(item => item.method === 'turn/start').length, 0);
  assert.equal(authClient.closedCount, 1);
  assert.equal(auth.brokerClosed(), 0);
  assert.match((await current()).agent!.activity!, /No API-key fallback/);
  await conversation.wakeConversation();
  assert.equal((await current()).agent!.status, 'paused');
  assert.equal((await conversation.loadConversation()).messages.find(message => message.id === 'initial')?.status, 'received');

  await reset('uncertain-restart');
  saved = await loadAgentJournal((await current()).id);
  saved.codex = { threadId: 'thread-private', pendingMessageIds: ['initial'], activeTurnId: 'interrupted-turn' };
  saved.consumedMessageIds = ['initial'];
  saved.inFlight = true;
  await saveAgentJournal((await current()).id, saved);
  let reconnects = 0;
  await runCodexAcquisition(await current(), signal(), 'You are Torplex.', { connect: async () => { reconnects++; throw new Error('Must not reconnect without fresh user intent'); } });
  assert.equal(reconnects, 0);
  assert.equal((await current()).agent!.status, 'paused');
  await conversation.wakeConversation();
  assert.equal((await current()).agent!.status, 'paused');

  await reset('user-stop');
  const abort = new AbortController();
  const stoppedClient = new FakeClient();
  const stopped = harness(stoppedClient);
  stoppedClient.onTurn = async () => {
    await conversation.stopConversation();
    await updateIngestRequest((await current()).id, request => { request.status = 'paused'; });
    abort.abort(new Error('User stopped the search'));
  };
  await runCodexAcquisition(await current(), abort.signal, 'You are Torplex.', stopped.dependencies);
  stopped.assertClean();
  assert(stoppedClient.requests.some(item => item.method === 'turn/interrupt'));
  assert.equal((await current()).agent!.status, 'paused');
  assert.equal((await loadAgentJournal((await current()).id)).inFlight, false);
  assert.equal((await conversation.loadConversation()).paused, true);

  await reset('cleanup-failure');
  const cleanupClient = new FakeClient();
  const cleanup = harness(cleanupClient);
  const ordinaryBroker = cleanup.dependencies.broker;
  cleanup.dependencies.broker = async options => {
    const opened = await ordinaryBroker(options);
    return { close: async () => { await opened.close(); throw new Error('Simulated socket cleanup failure'); } };
  };
  cleanupClient.onTurn = async id => {
    await cleanup.call('answer_user', answerArgs, 'cleanup-answer');
    cleanupClient.complete(id);
  };
  await assert.rejects(runCodexAcquisition(await current(), signal(), 'You are Torplex.', cleanup.dependencies), /socket cleanup failure/);
  assert.equal(cleanupClient.closedCount, 1, 'worker always closes even if its broker cleanup fails');
  console.log('PASS: native Codex acquisition boundaries');
} finally {
  await rm(root, { recursive: true, force: true });
}
