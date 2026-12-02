import type { Page } from '@playwright/test';

export type UiMessage = { id: string; role: 'user' | 'assistant' | 'activity'; content: string; createdAt: string; status?: 'pending' | 'received' };
export function message(id: string, role: UiMessage['role'], content: string): UiMessage { return { id, role, content, createdAt: new Date().toISOString() }; }

export async function conversationFixture(page: Page) {
  const conversation = { id: 'fixture-conversation', messages: [] as UiMessage[], status: 'idle' as 'idle' | 'working' | 'paused' | 'error', approved: false, activity: '', fastMode: false };
  const state = { conversation, requests: [] as any[], posts: [] as any[], failNextSend: false, failNextSettings: false };
  await page.route('**/api/ingest{,?*}', route => route.fulfill({ json: { requests: state.requests } }));
  await page.route('**/api/conversation{,?*}', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      state.posts.push(body);
      if (state.failNextSend) { state.failNextSend = false; await route.fulfill({ status: 503, json: { error: 'Connection interrupted. Retry your message.' } }); return; }
      if (body.action === 'settings') {
        if (state.failNextSettings) { state.failNextSettings = false; await route.fulfill({ status: 503, json: { error: 'Could not save Fast mode. Please try again.' } }); return; }
        conversation.fastMode = body.fastMode;
      } else if (body.action) {
        conversation.status = body.action === 'stop' ? 'paused' : 'working';
        conversation.activity = body.action === 'stop' ? 'AI paused. Your downloads continue.' : 'Checking sources';
      } else {
        conversation.approved = true;
        conversation.status = 'working';
        conversation.activity = 'Checking sources';
        if (!conversation.messages.some(message => message.id === body.clientMessageId)) conversation.messages.push({ ...message(body.clientMessageId, 'user', body.message), status: 'pending' });
      }
    }
    await route.fulfill({ json: { conversation } });
  });
  return state;
}
