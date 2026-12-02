<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { beginCrtActivity } from '../client/crt-activity.js';
  import ConversationMessage from './ConversationMessage.svelte';

  type Message = { id: string; role: 'user' | 'assistant' | 'activity' | 'system'; content: string; createdAt: string; status?: 'pending' | 'received' | 'streaming'; turnId?: string };
  type Conversation = { id: string; requestId?: string; messages: Message[]; status: 'idle' | 'working' | 'paused' | 'error'; activity?: string; approved: boolean; fastMode?: boolean };
  const draftKey = 'torplex:conversation-draft';
  let conversation: Conversation = { id: '', messages: [], status: 'idle', approved: false };
  let draft = '';
  let approval = false;
  let loaded = false;
  let sending = false;
  let actionPending = '';
  let loadError = '';
  let sendError = '';
  let pendingAttempt: { message: string; clientMessageId: string } | null = null;
  let transcript: HTMLDivElement;
  let nearBottom = true;
  let unread = false;
  let destroyed = false;
  let mutationVersion = 0;
  let stopActivity: (() => void) | undefined;
  let readController: AbortController | undefined;
  $: messages = conversation.messages.filter(message => message.role === 'user' || message.role === 'assistant');
  $: activities = conversation.messages.filter(message => message.role === 'activity' || message.role === 'system');
  $: working = conversation.status === 'working';
  $: showWorking = loaded && working && !loadError;
  $: activityText = (conversation.activity || '').replace(/^Working:\s*/i, '');
  $: statusLabel = ({ idle: 'Ready', working: 'Working', paused: 'Paused', error: 'Needs attention' })[conversation.status];
  $: canSend = loaded && !sending && !actionPending && !!draft.trim() && (conversation.approved || approval);

  function rememberDraft() {
    try { sessionStorage.setItem(draftKey, JSON.stringify({ draft, pendingAttempt })); } catch { /* Storage can be unavailable. */ }
  }
  function onTranscriptScroll() {
    nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 72;
    if (nearBottom) unread = false;
  }
  function jumpToLatest() {
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
    nearBottom = true;
    unread = false;
  }
  async function receive(next: Conversation) {
    if (destroyed) return;
    const follow = !loaded || nearBottom;
    const previousLast = messages.at(-1);
    const nextMessages = next.messages.filter(message => message.role === 'user' || message.role === 'assistant');
    const nextLast = nextMessages.at(-1);
    const changed = previousLast?.id !== nextLast?.id || previousLast?.content !== nextLast?.content;
    conversation = next;
    loaded = true;
    if (next.status === 'working' && !stopActivity) stopActivity = beginCrtActivity('ai');
    if (next.status !== 'working' && stopActivity) { stopActivity(); stopActivity = undefined; }
    if (pendingAttempt && next.messages.some(message => message.id === pendingAttempt?.clientMessageId)) {
      if (draft.trim() === pendingAttempt.message) draft = '';
      pendingAttempt = null;
      sendError = '';
      rememberDraft();
    }
    await tick();
    if (destroyed) return;
    if (follow && changed) jumpToLatest();
    else if (changed) unread = true;
  }
  async function refresh() {
    const version = mutationVersion;
    readController?.abort();
    const controller = new AbortController();
    readController = controller;
    try {
      const response = await fetch('/api/conversation', { cache: 'no-store', signal: controller.signal });
      const body = await response.json();
      if (!response.ok || !body.conversation) throw new Error(body.error || 'Could not load the conversation.');
      if (version !== mutationVersion || destroyed) return;
      loadError = '';
      await receive(body.conversation);
    } catch (error) {
      if (!destroyed && !controller.signal.aborted && version === mutationVersion) loadError = error instanceof Error ? error.message : 'Could not load the conversation.';
    }
  }
  async function send() {
    if (!canSend) return;
    const message = draft.trim();
    const clientId = () => globalThis.crypto?.randomUUID?.() || `message-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const attempt = pendingAttempt?.message === message ? pendingAttempt : { message, clientMessageId: clientId() };
    pendingAttempt = attempt;
    rememberDraft();
    sending = true;
    sendError = '';
    mutationVersion++;
    try {
      const response = await fetch('/api/conversation', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...attempt, ...(!conversation.approved ? { approved: true } : {}) }),
      });
      const body = await response.json();
      if (!response.ok || !body.conversation) throw new Error(body.error || 'Could not confirm message delivery. You can retry.');
      mutationVersion++;
      await receive(body.conversation);
      if (draft.trim() === message) draft = '';
      if (pendingAttempt?.clientMessageId === attempt.clientMessageId) pendingAttempt = null;
      rememberDraft();
    } catch (error) {
      sendError = error instanceof Error ? error.message : 'Could not confirm message delivery. You can retry.';
    } finally { sending = false; }
  }
  async function control(action: 'stop' | 'resume' | 'settings') {
    if (actionPending || sending) return;
    actionPending = action;
    sendError = '';
    mutationVersion++;
    try {
      const response = await fetch('/api/conversation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...(action === 'settings' ? { fastMode: !conversation.fastMode } : {}) }) });
      const body = await response.json();
      if (!response.ok || !body.conversation) throw new Error(body.error || 'Could not update the conversation.');
      mutationVersion++;
      await receive(body.conversation);
    } catch (error) { sendError = error instanceof Error ? error.message : 'Could not update the conversation.'; }
    finally { actionPending = ''; }
  }
  function composerKeydown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void send(); }
  }
  function timeLabel(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  onMount(() => {
    destroyed = false;
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) || '{}');
      if (typeof saved.draft === 'string') draft = saved.draft;
      if (typeof saved.pendingAttempt?.message === 'string' && typeof saved.pendingAttempt?.clientMessageId === 'string') pendingAttempt = saved.pendingAttempt;
    } catch { /* Start with an empty draft. */ }
    draft = new URLSearchParams(location.search).get('prompt') || draft;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (!destroyed) timer = setTimeout(poll, conversation.status === 'working' ? 1500 : 4000);
    };
    void poll();
    return () => { destroyed = true; clearTimeout(timer); readController?.abort(); stopActivity?.(); };
  });
</script>

<section class="conversation-panel" aria-labelledby="conversation-title" data-state={conversation.status}>
  <header class="conversation-band">
    <div class="conversation-identity">
      <span class="conversation-emblem" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a8 8 0 0 1-8 8H5l-3 2v-10a9 9 0 0 1 18 0Z" /><path d="M7 10h8M7 14h5" /></svg></span>
      <div><span class="conversation-code">AI CONVERSATION / 01</span><h2 id="conversation-title">Talk to COMPUTER</h2><p class="conversation-intro">Ask for something, follow up, or change direction. Just send a message.</p></div>
    </div>
    <span class="conversation-state" class:working={showWorking}><i aria-hidden="true"></i>{loadError ? 'Reconnecting' : loaded ? statusLabel : 'Connecting'}</span>
  </header>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable transcript must support keyboard scrolling.) -->
  <div class="conversation-transcript" bind:this={transcript} on:scroll={onTranscriptScroll} role="log" aria-label="Conversation history" aria-live="polite" aria-relevant="additions text" tabindex="0">
    {#if !loaded && !loadError}<p class="conversation-empty">Loading your conversation…</p>
    {:else if loaded && !messages.length}
      <div class="conversation-empty"><strong>What would you like in Plex?</strong><p>Tell me what you want. I’ll build the list, find sources, and start downloads. You can add details or change direction here at any time.</p></div>
    {/if}
    {#each messages as message (message.id)}
      <article class="conversation-message" class:from-user={message.role === 'user'} data-message-id={message.id}>
        <span class="conversation-avatar" aria-hidden="true">
          {#if message.role === 'user'}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="8" r="3.5" /><path d="M5 20v-2a7 7 0 0 1 14 0v2" /></svg>
          {:else}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 1-8 8H7l-4 2V11a8.5 8.5 0 0 1 17 0Z" /><path d="M8 10h7M8 14h4" /></svg>{/if}
        </span>
        <div class="conversation-message-body">
          <div class="conversation-message-heading"><strong>{message.role === 'user' ? 'You' : 'COMPUTER'}</strong><time datetime={message.createdAt}>{timeLabel(message.createdAt)}</time>{#if message.role === 'user' && message.status === 'pending'}<span class="message-pending">Waiting to be read</span>{/if}</div>
          <div class="conversation-bubble">{#if message.role === 'assistant'}<ConversationMessage content={message.content} />{:else}<p>{message.content}</p>{/if}</div>
        </div>
      </article>
    {/each}
  </div>
  {#if unread}<button class="conversation-jump secondary-button" type="button" on:click={jumpToLatest}>Jump to latest message ↓</button>{/if}

  <div class="conversation-progress" class:working={showWorking}>
    <div class="conversation-progress-copy" role="status" aria-atomic="true">
      {#if showWorking}
        <span class="conversation-working-animation" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
        <div class="conversation-working-copy"><strong>COMPUTER is working</strong><span>{activityText || 'Working on your request. You can keep talking to me.'}</span></div>
      {:else}
        <span class="conversation-progress-dot" aria-hidden="true"></span>
        <span>{loadError ? 'Reconnecting to COMPUTER. Waiting for a fresh status…' : !loaded ? 'Connecting to your saved conversation…' : conversation.status === 'paused' ? 'AI paused. Your downloads continue.' : conversation.status === 'error' ? 'AI needs attention. Send a message or resume when you’re ready.' : activityText || 'Your conversation and progress are saved.'}</span>
      {/if}
    </div>
    {#if working}<button type="button" class="danger-button" disabled={!!actionPending || sending} on:click={() => control('stop')}>{actionPending === 'stop' ? 'Stopping…' : 'Stop AI'}</button>
    {:else if loaded && conversation.approved && ['paused', 'error'].includes(conversation.status)}<button type="button" class="secondary-button" disabled={!!actionPending || sending} on:click={() => control('resume')}>{actionPending === 'resume' ? 'Resuming…' : 'Resume AI'}</button>{/if}
  </div>
  {#if ['paused', 'error'].includes(conversation.status)}<p class="conversation-resume-note">Sending a message or choosing Resume AI starts an AI session. Downloads continue independently.</p>{/if}
  {#if activities.length}
    <details class="conversation-activity"><summary>Activity log <span>{activities.length}</span></summary><ol>{#each activities as activity (activity.id)}<li><time datetime={activity.createdAt}>{timeLabel(activity.createdAt)}</time><span>{activity.content}</span></li>{/each}</ol></details>
  {/if}
  {#if loadError}<div class="conversation-error" role="alert"><p>{loadError}</p><button class="secondary-button" type="button" on:click={refresh}>Reconnect</button></div>{/if}
  {#if sendError}<p class="conversation-error" role="alert">{sendError}</p>{/if}

  <form class="conversation-composer" on:submit|preventDefault={send}>
    <label for="conversation-message">Message COMPUTER</label>
    <textarea id="conversation-message" rows="2" maxlength="8000" bind:value={draft} on:input={(event) => { draft = event.currentTarget.value; rememberDraft(); }} on:keydown={composerKeydown} placeholder={messages.length ? 'Reply to COMPUTER…' : 'What would you like to watch?'} aria-describedby="conversation-composer-hint"></textarea>
    <div class="conversation-speed">
      <button class="conversation-fast-toggle" type="button" role="switch" aria-checked={!!conversation.fastMode} aria-labelledby="conversation-fast-label" aria-describedby="conversation-fast-hint" aria-busy={actionPending === 'settings'} disabled={!loaded || !!loadError || !!actionPending || sending} on:click={() => control('settings')}>
        <span class="conversation-switch-track" aria-hidden="true"><i></i></span>
        <span id="conversation-fast-label">Fast mode</span>
        <span class="conversation-fast-value" aria-hidden="true">{actionPending === 'settings' ? 'Saving…' : conversation.fastMode ? 'On' : 'Off'}</span>
      </button>
      <p id="conversation-fast-hint">Faster AI, higher subscription usage.<span>Applies to the next AI turn.</span></p>
    </div>
    {#if loaded && !conversation.approved}
      <label class="conversation-approval"><input type="checkbox" bind:checked={approval} /><span>I approve automatic downloads for this conversation and have the rights to download the requested content.</span></label>
    {/if}
    <div class="conversation-composer-actions"><p id="conversation-composer-hint">{working ? 'Messages sent while I work will guide what I do next.' : 'One conversation for your requests, changes, and progress.'}<span>Ctrl / ⌘ + Enter to send</span></p><button class="primary-button" type="submit" disabled={!canSend}>{sending ? 'Sending…' : 'Send message'}</button></div>
  </form>
</section>
