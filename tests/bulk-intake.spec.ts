import { expect, test } from '@playwright/test';
import { conversationFixture, message } from './fixtures/conversation-ui';
const baseUrl = process.env.TORPLEX_E2E_URL;
const password = process.env.TORPLEX_E2E_PASSWORD;

test('approved chat survives navigation without metadata forms', async ({ page }) => {
  test.skip(!baseUrl || !password, 'Torplex URL and password are required');
  await page.request.post(`${baseUrl}/auth/login`, { data: { password } });
  const state = await conversationFixture(page);
  await page.goto(`${baseUrl}/add`);
  await page.getByRole('textbox', { name: 'Message Torplex' }).fill('Halloween Baking Championship full series');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  await page.getByRole('checkbox', { name: /I approve automatic downloads/ }).check();
  await page.getByRole('button', { name: 'Send message' }).click();
  expect(state.posts[0].approved).toBe(true);
  await expect(page.getByRole('log')).toContainText('Halloween Baking Championship full series');
  await expect(page.getByLabel('Torrent file', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Destination path', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('log')).toContainText('Halloween Baking Championship full series');
  await expect(page.getByRole('textbox', { name: 'Message Torplex' })).toBeEnabled();
  await expect(page.getByRole('checkbox', { name: /I approve automatic downloads/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Downloads', exact: true })).toBeVisible();
  expect(state.posts).toHaveLength(1);
});

test('AI can be stopped independently of partially filled downloads', async ({ page }) => {
  test.skip(!baseUrl || !password, 'Torplex URL and password are required');
  await page.request.post(`${baseUrl}/auth/login`, { data: { password } });
  const state = await conversationFixture(page);
  Object.assign(state.conversation, { approved: true, status: 'working', messages: [message('reply', 'assistant', 'One episode is in Plex. I am checking sources for the second.')] });
  state.requests = [{ id: 'ingest-test', prompt: 'Example Show season 1', status: 'working', progress: [], sources: [], works: [{ id: 'show', title: 'Example Show', year: 2020, type: 'show', requiredSeasons: [1], catalogComplete: true, units: [
    { key: 'S01E01', title: 'First', season: 1, episode: 1, status: 'complete' }, { key: 'S01E02', title: 'Second', season: 1, episode: 2, status: 'queued' },
  ] }] }];
  await page.goto(`${baseUrl}/add`);
  await expect(page.getByText('1 / 2 in Plex')).toBeVisible();
  await page.getByRole('button', { name: 'Stop AI', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resume AI', exact: true })).toBeVisible();
  expect(state.posts[0]).toEqual({ action: 'stop' });
  await expect(page.getByText('1 / 2 in Plex')).toBeVisible();
});
