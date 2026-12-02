import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "torplex-conversation-races-"));
process.env.TORPLEX_INGEST_WORKER = "false";
process.env.BATCH_DIR = root;
const realConversation = { ...await import("../../src/lib/server/conversation-store") };
const realJournal = { ...await import("../../src/lib/server/acquisition-journal") };
let beforeInboxRead: (() => Promise<void>) | undefined;
let afterActivity: ((content: string) => Promise<void>) | undefined;
let afterInboxAck: (() => Promise<void>) | undefined;
let afterJournalSave: ((journal: Awaited<ReturnType<typeof realJournal.loadAgentJournal>>) => Promise<void>) | undefined;
mock.module("../../src/lib/server/conversation-store", () => ({
  ...realConversation,
  pendingConversationMessages: async (requestId: string, seen: string[]) => {
    await beforeInboxRead?.();
    return realConversation.pendingConversationMessages(requestId, seen);
  },
  acknowledgeConversationMessages: async (ids: string[]) => {
    await realConversation.acknowledgeConversationMessages(ids);
    await afterInboxAck?.();
  },
  appendConversationMessage: async (...args: Parameters<typeof realConversation.appendConversationMessage>) => {
    await realConversation.appendConversationMessage(...args);
    if (args[1].role === "activity") await afterActivity?.(args[1].content);
  },
}));
mock.module("../../src/lib/server/acquisition-journal", () => ({
  ...realJournal,
  saveAgentJournal: async (...args: Parameters<typeof realJournal.saveAgentJournal>) => {
    await realJournal.saveAgentJournal(...args);
    await afterJournalSave?.(args[1]);
  },
}));

const { runAcquisitionAgent } = await import("../../src/lib/server/acquisition-agent");
const { executeAcquisitionTool } = await import("../../src/lib/server/acquisition-tools");
const { listIngestRequests, updateIngestRequest, ensureConversationRequest, createIngestRequest } = await import("../../src/lib/server/ingest-store");
const { loadAgentJournal, saveAgentJournal } = await import("../../src/lib/server/acquisition-journal");
const current = async () => (await listIngestRequests())[0];
const signal = () => new AbortController().signal;
let nextAnswer = 0;
const answer = (text: string) => ({ output: [{ type: "function_call", name: "answer_user", call_id: `answer-${nextAnswer++}`,
  arguments: JSON.stringify({ answer: text, reason: "The user only requested an informational answer" }) }] });
const call = (id: string, name = "get_state") => ({ type: "function_call", name, call_id: id, arguments: "{}" });
async function reset(name: string) {
  beforeInboxRead = undefined; afterActivity = undefined;
  afterInboxAck = undefined; afterJournalSave = undefined;
  process.env.BATCH_DIR = join(root, name);
  await mkdir(process.env.BATCH_DIR, { recursive: true });
}

try {
  // The message arrives after the recovery branch's initial inbox check but before
  // pending tool dispatch. It must authorize a response, not get consumed then paused.
  await reset("recovery-steer");
  await realConversation.sendConversationMessage("Explain downloads", true, "initial");
  await runAcquisitionAgent(await current(), signal(), { respond: async () => answer("Initial answer") });
  let request = await current();
  const journal = await loadAgentJournal(request.id);
  journal.history.push(call("old-recovery-action")); journal.runStatus = "running";
  await saveAgentJournal(request.id, journal);
  await updateIngestRequest(request.id, r => { r.agent!.status = "running"; r.status = "working"; });
  let inboxReads = 0; let responses = 0; let staleActions = 0;
  beforeInboxRead = async () => {
    if (++inboxReads === 2) await realConversation.sendConversationMessage("Use this latest clarification", false, "recovery-steer");
  };
  await runAcquisitionAgent(await current(), signal(), {
    respond: async history => {
      responses++;
      assert(history.some(item => item.role === "user" && item.content === "Use this latest clarification"));
      return answer("Clarification handled");
    },
    execute: async (name, args, ctx) => {
      if (name === "answer_user") return executeAcquisitionTool(name, args, ctx);
      staleActions++; return {};
    },
  });
  assert.equal(responses, 1); assert.equal(staleActions, 0);
  assert.equal((await current()).agent!.status, "complete");

  // Progress persistence is asynchronous. A steer arriving there still precedes
  // the actual tool invocation and must suppress that planned action.
  await reset("pre-dispatch-steer");
  await realConversation.sendConversationMessage("Check current activity", true, "initial");
  let injected = false; responses = 0; staleActions = 0;
  afterActivity = async content => {
    if (!injected && content === "Working: get state") {
      injected = true;
      await realConversation.sendConversationMessage("Explain it instead", false, "pre-dispatch-steer");
    }
  };
  await runAcquisitionAgent(await current(), signal(), {
    respond: async history => {
      if (++responses === 1) return { output: [call("stale-after-progress")] };
      assert(history.some(item => item.role === "user" && item.content === "Explain it instead"));
      const paired = history.find(item => item.type === "function_call_output" && item.call_id === "stale-after-progress");
      assert.equal(JSON.parse(paired.output).superseded, true);
      return answer("Explanation supplied");
    },
    execute: async (name, args, ctx) => {
      if (name === "answer_user") return executeAcquisitionTool(name, args, ctx);
      staleActions++; return {};
    },
  });
  assert.equal(injected, true); assert.equal(staleActions, 0); assert.equal(responses, 2);

  // Models may emit several function calls at once. A terminal result is a hard
  // dispatch boundary even when another action was already present in the response.
  for (const terminal of ["finish", "ask_user"]) {
    await reset(`terminal-${terminal}`);
    await realConversation.sendConversationMessage("Handle the current request", true, "initial");
    staleActions = 0;
    await runAcquisitionAgent(await current(), signal(), {
      respond: async () => ({ output: [call("terminal", terminal), call("must-not-run")] }),
      execute: async (name, _args, ctx) => {
        if (name !== terminal) { staleActions++; return {}; }
        ctx.request.agent!.status = terminal === "finish" ? "complete" : "paused";
        return terminal === "finish" ? { finished: true, summary: "Done" } : { waiting: true, question: "Required detail?" };
      },
    });
    assert.equal(staleActions, 0);
    const saved = await loadAgentJournal((await current()).id);
    const paired = saved.history.find(item => item.type === "function_call_output" && item.call_id === "must-not-run");
    assert.equal(JSON.parse(paired.output).notExecuted, true);
  }

  // A pending request can survive a crash before the inbox file commit. It is
  // not permission to start a paid conversation turn without its durable message.
  await reset("missing-inbox");
  request = await ensureConversationRequest("Find a film", "torplex-main");
  responses = 0;
  await runAcquisitionAgent(request, signal(), { respond: async () => { responses++; return answer("Should not run"); } });
  assert.equal(responses, 0); assert.equal((await current()).agent!.status, "paused");

  // Wake and stop serialize through the same durable conversation transaction.
  // Even if a pending request remains, the paused inbox cannot authorize sampling.
  await reset("wake-stop");
  await realConversation.sendConversationMessage("Explain current progress", true, "initial");
  await Promise.all([realConversation.wakeConversation(), realConversation.stopConversation()]);
  assert.equal((await realConversation.loadConversation()).paused, true);
  responses = 0;
  await runAcquisitionAgent(await current(), signal(), { respond: async () => { responses++; return answer("Should not run"); } });
  assert.equal(responses, 0);

  // First-load migration displays legacy work without creating a conversation.
  // Stop must return that exact request so the API can abort its live controller.
  await reset("legacy-stop");
  request = await createIngestRequest("Existing approved acquisition");
  await updateIngestRequest(request.id, r => { r.agent!.status = "running"; r.status = "working"; });
  assert.equal((await realConversation.loadConversation()).requestId, undefined);
  assert.equal((await realConversation.conversationView()).status, "working");
  assert.equal(await realConversation.stopConversation(), request.id);
  assert.equal((await realConversation.loadConversation()).paused, true);
  assert.equal((await realConversation.loadConversation()).requestId, request.id);
  assert.equal((await realConversation.loadConversation()).messages.length, 0);
  await realConversation.wakeConversation();
  assert.equal((await realConversation.conversationView()).status, "paused");
  assert.equal((await loadAgentJournal(request.id)).history.length, 0);

  // Stop may land at any await between reading the inbox and invoking the model.
  // An old worker must neither acknowledge a new turn nor lose the old input it
  // read without completing a response. Stop alone never authorizes another call.
  for (const boundary of ["inbox-read", "checkpoint", "ack", "model-progress", "model-response"]) {
    await reset(`stop-${boundary}`);
    await realConversation.sendConversationMessage("Original unhandled instruction", true, "initial");
    request = await current();
    const before = await loadAgentJournal(request.id);
    before.history.push(call("previous-planned-action"));
    await saveAgentJournal(request.id, before);
    const controller = new AbortController();
    let stopped = false; let reads = 0; let oldResponses = 0; let toolExecutions = 0;
    const stopAtBoundary = async () => {
      if (stopped) return;
      stopped = true;
      await realConversation.stopConversation();
      controller.abort(new Error("Request paused"));
      await updateIngestRequest(request.id, r => { r.status = "paused"; });
      // Reproduce the original race: the replacement turn can already be durable
      // while the aborted worker is still awaiting its old inbox read.
      if (boundary === "inbox-read") {
        await realConversation.sendConversationMessage("Follow-up after Stop", false, "follow-up");
      }
    };
    if (boundary === "inbox-read") beforeInboxRead = async () => { if (++reads === 2) await stopAtBoundary(); };
    if (boundary === "checkpoint") afterJournalSave = async saved => { if (saved.consumedMessageIds?.includes("initial")) await stopAtBoundary(); };
    if (boundary === "ack") afterInboxAck = stopAtBoundary;
    if (boundary === "model-progress") afterActivity = async content => {
      if (content === "Reviewing the evidence and choosing the next step") await stopAtBoundary();
    };
    await runAcquisitionAgent(await current(), controller.signal, {
      respond: async () => {
        oldResponses++;
        if (boundary === "model-response") { await stopAtBoundary(); throw controller.signal.reason; }
        return answer("This dispatch must not occur");
      },
      execute: async () => { toolExecutions++; return {}; },
    });
    assert.equal(stopped, true, `${boundary}: stop injection ran`);
    assert.equal(oldResponses, boundary === "model-response" ? 1 : 0, `${boundary}: no model dispatch after Stop`);
    assert.equal(toolExecutions, 0, `${boundary}: no old planned tool ran`);
    const released = await loadAgentJournal(request.id);
    assert(released.releasedMessageIds?.includes("initial"), `${boundary}: durable release intent`);
    assert(!released.consumedMessageIds?.includes("initial"), `${boundary}: unhandled claim rolled back`);
    assert.equal(released.history.filter(item => item.role === "user" && item.content === "Original unhandled instruction").length, 0);

    beforeInboxRead = undefined; afterInboxAck = undefined; afterJournalSave = undefined; afterActivity = undefined;
    if (boundary === "ack") {
      // Simulate a crash after the release journal commit but before its inbox
      // commit: only the durable release intent survives for startup to repair.
      await realConversation.acknowledgeConversationMessages(["initial"]);
    }
    await realConversation.wakeConversation();
    if (boundary !== "inbox-read") {
      assert.equal((await realConversation.loadConversation()).paused, true);
      assert.equal((await current()).agent!.status, "paused");
      let automaticResponses = 0;
      await runAcquisitionAgent(await current(), signal(), { respond: async () => { automaticResponses++; return answer("Must stay stopped"); } });
      assert.equal(automaticResponses, 0, `${boundary}: Stop did not authorize another paid turn`);
      await realConversation.sendConversationMessage("Follow-up after Stop", false, "follow-up");
    }
    const inbox = await realConversation.loadConversation();
    assert.equal(inbox.messages.find(m => m.id === "initial")?.status, "pending", `${boundary}: unhandled input is runnable`);
    assert.equal(inbox.messages.find(m => m.id === "follow-up")?.status, "pending", `${boundary}: fresh input is runnable`);
    assert.equal((await current()).agent!.status, "pending");
    let newResponses = 0;
    await runAcquisitionAgent(await current(), signal(), {
      respond: async history => {
        newResponses++;
        for (const text of ["Original unhandled instruction", "Follow-up after Stop"]) {
          assert.equal(history.filter(item => item.role === "user" && item.content === text).length, 1, `${boundary}: instruction appears exactly once`);
        }
        const paired = history.filter(item => item.type === "function_call_output" && item.call_id === "previous-planned-action");
        assert.equal(paired.length, 1, `${boundary}: prior tool remains correctly paired`);
        assert.equal(JSON.parse(paired[0].output).superseded, true);
        return answer("Both instructions handled after explicit continuation");
      },
    });
    assert.equal(newResponses, 1);
    assert.equal((await current()).agent!.status, "complete");
    assert.equal((await loadAgentJournal(request.id)).releasedMessageIds?.length, 0);
    assert(!(await realConversation.loadConversation()).messages.some(m => m.role === "user" && m.status === "pending"));
  }
  console.log("PASS: conversation race boundaries — recovery steering, pre-dispatch steering, terminal dispatch, torn inbox, wake/stop, aborted inbox/checkpoint/ack/progress/response and durable release recovery");
} finally { await rm(root, { recursive: true, force: true }); }
