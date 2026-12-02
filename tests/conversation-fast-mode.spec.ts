import { expect, test } from '@playwright/test';
import { conversationFixture, message } from './fixtures/conversation-ui';

const baseUrl = process.env.TORPLEX_E2E_MOCK_URL;
test.beforeEach(() => test.skip(!baseUrl, 'TORPLEX_E2E_MOCK_URL is required; these tests use synthetic conversation state.'));

test('Fast mode starts off, saves with keyboard controls, and preserves an unsent draft across reloads', async ({ page }) => {
  const state = await conversationFixture(page);
  await page.goto(baseUrl!);
  const toggle = page.getByRole('switch', { name: 'Fast mode', exact: true });
  const composer = page.getByRole('textbox', { name: 'Message COMPUTER' });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription('Faster AI, higher subscription usage. Applies to the next AI turn.');
  await composer.fill('Keep this draft while I change the speed preference');
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toBeChecked();
  await expect(composer).toHaveValue('Keep this draft while I change the speed preference');
  expect(state.posts).toEqual([{ action: 'settings', fastMode: true }]);
  expect(state.conversation.status).toBe('idle');
  expect(state.conversation.approved).toBe(false);
  expect(state.conversation.messages).toEqual([]);
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(composer).toHaveValue('Keep this draft while I change the speed preference');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await expect(composer).toHaveValue('Keep this draft while I change the speed preference');
  expect(state.posts).toEqual([{ action: 'settings', fastMode: true }, { action: 'settings', fastMode: false }]);
  expect(state.conversation.status).toBe('idle');
  expect(state.conversation.messages).toEqual([]);
});

for (const status of ['working', 'paused'] as const) {
  test(`changing Fast mode while ${status} leaves the existing AI turn, activity, and draft unchanged`, async ({ page }) => {
    const state = await conversationFixture(page);
    Object.assign(state.conversation, { status, approved: true, activity: 'Inspecting the existing episode source' });
    state.conversation.messages = [message('existing-user', 'user', 'Continue the series'), message('existing-assistant', 'assistant', 'I am inspecting the source files.')];
    const beforeMessages = structuredClone(state.conversation.messages);
    await page.goto(baseUrl!);
    const toggle = page.getByRole('switch', { name: 'Fast mode', exact: true });
    const composer = page.getByRole('textbox', { name: 'Message COMPUTER' });
    await composer.fill('Unsent guidance stays here');
    for (const enabled of [true, false]) {
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-checked', String(enabled));
      await expect(page.locator('.conversation-panel')).toHaveAttribute('data-state', status);
      await expect(page.getByRole('button', { name: status === 'working' ? 'Stop AI' : 'Resume AI', exact: true })).toBeEnabled();
      await expect(composer).toHaveValue('Unsent guidance stays here');
      if (status === 'working') {
        await expect(page.locator('.conversation-working-animation')).toBeVisible();
        await expect(page.locator('.conversation-working-copy')).toContainText('Inspecting the existing episode source');
      } else {
        await expect(page.locator('.conversation-working-animation')).toHaveCount(0);
      }
    }
    expect(state.posts).toEqual([{ action: 'settings', fastMode: true }, { action: 'settings', fastMode: false }]);
    expect(state.conversation.status).toBe(status);
    expect(state.conversation.activity).toBe('Inspecting the existing episode source');
    expect(state.conversation.messages).toEqual(beforeMessages);
  });
}

test('a failed Fast mode save keeps the previous preference and allows a retry without sending the draft', async ({ page }) => {
  const state = await conversationFixture(page);
  Object.assign(state.conversation, { status: 'working', approved: true, activity: 'Inspecting an episode' });
  state.failNextSettings = true;
  await page.goto(baseUrl!);
  const toggle = page.getByRole('switch', { name: 'Fast mode', exact: true });
  const composer = page.getByRole('textbox', { name: 'Message COMPUTER' });
  await composer.fill('Still an unsent draft');
  await toggle.click();
  await expect(page.getByRole('alert')).toHaveText('Could not save Fast mode. Please try again.');
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(composer).toHaveValue('Still an unsent draft');
  await expect(page.locator('.conversation-panel')).toHaveAttribute('data-state', 'working');
  expect(state.conversation.fastMode).toBe(false);
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(composer).toHaveValue('Still an unsent draft');
  expect(state.posts).toEqual([{ action: 'settings', fastMode: true }, { action: 'settings', fastMode: true }]);
  expect(state.conversation.messages).toEqual([]);
  expect(state.conversation.status).toBe('working');
  expect(state.conversation.activity).toBe('Inspecting an episode');
});

test('Fast mode and its next-turn hint fit phone screens in both themes', async ({ page }, testInfo) => {
  const state = await conversationFixture(page);
  state.conversation.approved = true;
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(baseUrl!);
  for (const theme of ['galaxy', 'intrepid']) {
    await page.evaluate(theme => localStorage.setItem('torplex:interface-theme', theme), theme);
    await page.reload();
    const toggle = page.getByRole('switch', { name: 'Fast mode', exact: true });
    await expect(toggle).toBeVisible();
    await expect(page.locator('#conversation-fast-hint')).toContainText('Applies to the next AI turn.');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    expect(await page.locator('.conversation-speed').evaluate(element => [element, ...element.querySelectorAll('button,p')].every(control => {
      const box = control.getBoundingClientRect();
      return box.left >= 0 && box.right <= 390 && box.width > 0;
    }))).toBe(true);
    await page.locator('.conversation-composer').screenshot({ path: testInfo.outputPath(`fast-mode-phone-${theme}.png`) });
  }
  expect(errors).toEqual([]);
});
