import { expect, test } from '@playwright/test';
import { conversationFixture, message } from './fixtures/conversation-ui';

const baseUrl = process.env.TORPLEX_E2E_MOCK_URL;
test.beforeEach(async () => { test.skip(!baseUrl, 'TORPLEX_E2E_MOCK_URL is required; these tests use synthetic API responses.'); });

test('one approved conversation persists and accepts steering while work is active', async ({ page }) => {
  const state = await conversationFixture(page);
  await page.goto(baseUrl!);
  const composer = page.getByRole('textbox', { name: 'Message COMPUTER' });
  await composer.fill('Halloween Baking Championship full series');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  await page.getByRole('checkbox', { name: /I approve automatic downloads/ }).check();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Waiting to be read')).toBeVisible();
  expect(state.posts[0]).toMatchObject({ approved: true, message: 'Halloween Baking Championship full series' });
  await expect(composer).toBeEnabled();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  state.conversation.messages[0].status = 'received';
  state.conversation.messages.push(message('reply-1', 'assistant', 'I found the episode list. I’m checking sources now.'), message('activity-1', 'activity', 'Catalog search completed'));
  await expect(page.getByText('I found the episode list. I’m checking sources now.')).toBeVisible();
  await expect(page.getByText('Catalog search completed')).toBeHidden();
  await composer.fill('Please include English captions');
  await page.getByRole('button', { name: 'Send message' }).click();
  expect(state.posts[1]).toMatchObject({ message: 'Please include English captions' });
  expect(state.posts[1]).not.toHaveProperty('approved');
  await page.reload();
  await expect(page.getByRole('log')).toContainText('Please include English captions');
  await expect(page.getByRole('log')).toContainText('I found the episode list.');
  await expect(composer).toBeEnabled();
  await expect(page.locator('.request-card, .research-readout, #quickSearch')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Downloads', exact: true })).toBeVisible();
});

test('stop and resume control AI while hierarchy and tactical transfer links stay available', async ({ page }) => {
  const state = await conversationFixture(page);
  Object.assign(state.conversation, { approved: true, status: 'working', activity: 'Checking sources' });
  state.requests = [{ id: 'fixture-request', status: 'working', prompt: 'Voyager', sources: [{ workId: 'voyager', unitKeys: ['S01E01'], queueId: 'mock-voyager' }], works: [{ id: 'voyager', title: 'Star Trek: Voyager', year: 1995, type: 'show', allSeasons: true, requiredSeasons: [1], catalogComplete: true, units: [
    { key: 'S01E01', season: 1, episode: 1, title: 'Caretaker', status: 'downloading' },
    { key: 'S01E02', season: 1, episode: 2, title: 'Parallax', status: 'missing' },
  ] }] }, { id: 'cancelled', prompt: 'Old cancelled request', status: 'cancelled', works: [] }];
  await page.goto(baseUrl!);
  await expect(page.getByRole('button', { name: 'Stop AI', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop AI', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resume AI', exact: true })).toBeVisible();
  expect(state.posts[0]).toEqual({ action: 'stop' });
  await page.getByRole('button', { name: 'Expand Star Trek: Voyager (1995)', exact: true }).click();
  await page.getByRole('button', { name: 'Expand Season 1', exact: true }).click();
  await expect(page.getByText('S01E01 · Caretaker', { exact: true })).toBeVisible();
  await expect(page.getByText('S01E02 · Parallax', { exact: true })).toBeVisible();
  await expect(page.locator('.manifest-row.active')).toHaveCount(3);
  await expect(page.getByRole('link', { name: /Tactical map: S01E01/ })).toHaveAttribute('href', '#tactical');
  await expect(page.getByText('Old cancelled request')).toHaveCount(0);
  await page.getByRole('button', { name: 'Resume AI', exact: true }).click();
  expect(state.posts[1]).toEqual({ action: 'resume' });
  await expect(page.getByRole('button', { name: 'Stop AI', exact: true })).toBeVisible();
});

test('failed sends retain a reloadable draft and retry the same message identifier', async ({ page }) => {
  const state = await conversationFixture(page);
  state.conversation.approved = true;
  state.failNextSend = true;
  await page.goto(baseUrl!);
  const composer = page.getByRole('textbox', { name: 'Message COMPUTER' });
  await composer.fill('Add the newly released season');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('Connection interrupted');
  await expect(composer).toHaveValue('Add the newly released season');
  await page.reload();
  await expect(composer).toHaveValue('Add the newly released season');
  await page.getByRole('button', { name: 'Send message' }).click();
  expect(state.posts[1].clientMessageId).toBe(state.posts[0].clientMessageId);
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('log').getByText('Add the newly released season', { exact: true })).toHaveCount(1);
});

test('new replies do not pull readers away from older messages', async ({ page }) => {
  const state = await conversationFixture(page);
  Object.assign(state.conversation, { approved: true, status: 'working' });
  state.conversation.messages = Array.from({ length: 20 }, (_, i) => message(`history-${i}`, i % 2 ? 'assistant' : 'user', `Saved message ${i}. This conversation remains available while sources are checked.`));
  await page.goto(baseUrl!);
  const log = page.getByRole('log');
  await expect(log.locator('article')).toHaveCount(20);
  await log.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll')); });
  state.conversation.messages.push(message('new-reply', 'assistant', 'A new source was found.'));
  await expect(page.getByRole('button', { name: /Jump to latest message/ })).toBeVisible();
  expect(await log.evaluate(element => element.scrollTop)).toBe(0);
  await page.getByRole('button', { name: /Jump to latest message/ }).click();
  await expect.poll(() => log.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(5);
  state.conversation.messages.push(message('new-reply-2', 'assistant', 'The next episode is queued.'));
  await expect(log).toContainText('The next episode is queued.');
  await expect.poll(() => log.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(5);
});

test('conversation fits phone screens in both LCARS themes', async ({ page }) => {
  const state = await conversationFixture(page);
  state.conversation.approved = true;
  state.conversation.messages.push(message('long-reply', 'assistant', `Here is the current status: ${'LongSourceName'.repeat(30)}`));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(baseUrl!);
  for (const theme of ['galaxy', 'intrepid']) {
    await page.evaluate(theme => localStorage.setItem('torplex:interface-theme', theme), theme);
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message COMPUTER' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    const fits = await page.locator('.conversation-panel').evaluate(element => [...element.querySelectorAll('button,textarea')].every(control => { const box = control.getBoundingClientRect(); return box.left >= 0 && box.right <= 390; }));
    expect(fits).toBe(true);
  }
});

test('assistant links and lists are readable while unsafe content stays escaped', async ({ page }) => {
  const state = await conversationFixture(page);
  state.conversation.approved = true;
  state.conversation.messages.push(message('formatted-reply', 'assistant', '**Current status**\n\n- Episode one is queued.\n- [Episode guide](https://example.com/episodes)\n\n<img src=x onerror=alert(1)>\n[unsafe](javascript:alert(1))'));
  await page.goto(baseUrl!);
  const log = page.getByRole('log');
  await expect(log.locator('.conversation-formatted strong')).toHaveText('Current status');
  await expect(log.getByRole('listitem')).toHaveCount(2);
  await expect(log.getByRole('link', { name: 'Episode guide' })).toHaveAttribute('href', 'https://example.com/episodes');
  await expect(log.getByRole('link', { name: 'Episode guide' })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(log.locator('img')).toHaveCount(0);
  await expect(log.getByRole('link', { name: 'unsafe' })).toHaveCount(0);
  await expect(log).toContainText('<img src=x onerror=alert(1)>');
});
