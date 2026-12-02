import { expect, test, type Page } from '@playwright/test';
import { conversationFixture } from './fixtures/conversation-ui';
import { manifestWorkKey } from '../src/lib/manifest-dismissal';

const baseUrl = process.env.TORPLEX_E2E_MOCK_URL;
test.beforeEach(() => test.skip(!baseUrl, 'TORPLEX_E2E_MOCK_URL is required; all transfers in this test are synthetic.'));

async function queuedFixture(page: Page) {
  const conversation = await conversationFixture(page);
  const keys = ['S01E01', 'S01E02', 'S02E01', 'S02E02', 'S02E03'];
  const units = keys.map(key => ({
    key, season: Number(key.slice(1, 3)), episode: Number(key.slice(4)),
    title: `Synthetic episode ${key}`, status: key === 'S02E03' ? 'missing' : 'queued',
  }));
  // Pausing AI research must not mislabel governor-queued downloads as paused.
  conversation.requests = [{
    id: 'queue-request', status: 'paused', prompt: 'Synthetic full series', updatedAt: new Date().toISOString(),
    sources: keys.slice(0, 4).map(key => ({ queueId: key, workId: 'queue-series', unitKeys: [key] })),
    works: [{ id: 'queue-series', title: 'Queue Test Series', year: 2025, type: 'show', allSeasons: true, requiredSeasons: [1, 2], catalogComplete: true, units }],
  }];
  const items = keys.slice(0, 4).map((key, index) => ({
    id: key, title: `Queue Test Series ${key}`, totalBytes: 1_000_000_000, status: 'pending',
    queueState: index < 2 ? 'queued' : index === 2 ? 'paused' : 'held',
    ingest: { requestId: 'queue-request', workId: 'queue-series', unitKeys: [key] },
    // Old telemetry intentionally remains to exercise the UI's status precedence.
    progress: { percent: 42, downloadedBytes: 420_000_000, totalBytes: 1_000_000_000, rate: '9.9MiB', eta: '9m', phase: 'verifying' },
  }));
  const standalone = {
    id: 'ordinary-queued', title: 'Standalone queued transfer', totalBytes: 1_000_000_000, status: 'pending', queueState: 'queued',
    progress: { percent: 73, downloadedBytes: 730_000_000, totalBytes: 1_000_000_000, rate: '8.8MiB', eta: '8m', phase: 'verifying' },
  };
  const status = {
    generatedAt: new Date().toISOString(),
    disk: { size: '3.6 TiB', used: '1.4 TiB', available: '2.2 TiB', usePercent: '39%' },
    totals: { totalItems: items.length + 1, activeItems: 0, completedItems: 0, percent: 48, activePercent: 0, activeEta: '', activeRateBytesPerSecond: 0, totalBytes: 5_000_000_000, doneBytes: 2_410_000_000 },
    items: [...items, standalone],
    batchLogTail: 'SYNTHETIC QUEUED TRANSFERS',
  };
  await page.route('**/api/status{,?*}', route => route.fulfill({ json: status }));
  await page.route('**/api/events{,?*}', route => route.fulfill({
    contentType: 'text/event-stream', headers: { 'cache-control': 'no-cache' },
    body: `retry: 200\nevent: status\ndata: ${JSON.stringify(status)}\n\n`,
  }));
  return { status, items, conversation };
}

test('governor queues are distinct from searches and manual pauses throughout the download hierarchy', async ({ page }, testInfo) => {
  const { status, items } = await queuedFixture(page);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(baseUrl!);
  const show = page.locator('.manifest-row[data-address="LIB"]');
  await expect(show.locator('.chip')).toHaveText('Search paused');
  await expect(show.locator('[data-role="detail"]')).toHaveText('0 downloading · 2 queued · 1 searching · 1 paused · 1 on hold');
  await page.getByRole('button', { name: 'Expand Queue Test Series (2025)', exact: true }).click();
  const seasonOne = page.locator('.manifest-row[data-address="S/1"]');
  await expect(seasonOne.locator('.chip')).toHaveText('Queued');
  await expect(seasonOne.locator('[data-role="detail"]')).toHaveText('0 downloading · 2 queued · 0 searching');
  await expect(page.locator('.manifest-row[data-address="S/2"] .chip')).toHaveText('Search paused');
  for (const season of [1, 2]) await page.getByRole('button', { name: `Expand Season ${season}`, exact: true }).click();

  const queued = page.locator('.manifest-row[data-address="S01E01"]');
  await expect(queued.locator('.chip')).toHaveText('Queued');
  await expect(queued).toHaveClass(/queued/);
  await expect(queued.locator('[data-role="progress-label"]')).toHaveText('42% of source');
  await expect(queued.locator('[data-role="detail"]')).toHaveText('Waiting for an available download slot');
  await expect(queued.locator('.item-rate > div').last()).toHaveText('—');
  await expect(queued.locator('.item-eta > div').last()).toHaveText('—');

  const paused = page.locator('.manifest-row[data-address="S02E01"]');
  await expect(paused.locator('.chip')).toHaveText('Paused');
  await expect(paused.locator('[data-role="detail"]')).toHaveText('Paused by request');
  await expect(paused.locator('.item-rate > div').last()).toHaveText('—');
  const held = page.locator('.manifest-row[data-address="S02E02"]');
  await expect(held.locator('.chip')).toHaveText('On hold');
  await expect(held.locator('[data-role="detail"]')).toHaveText('Waiting for a download change to finish');
  await expect(page.locator('.manifest-row[data-address="S02E03"] .chip')).toHaveText('Search paused');

  const standalone = page.locator('.item[data-item-id="ordinary-queued"]');
  await expect(standalone.locator('[data-role="status"]')).toHaveText('Queued');
  await expect(standalone.locator('[data-role="progress-label"]')).toHaveText('73%');
  await expect(standalone.locator('[data-role="detail"]')).toContainText('Waiting for an available download slot');
  await expect(standalone.locator('[data-role="rate"]')).toHaveText('-');
  await expect(standalone.locator('[data-role="eta"]')).toHaveText('-');
  await expect(standalone).toHaveClass(/pending queued/);
  await page.locator('.manifest-table').screenshot({ path: testInfo.outputPath('queued-hierarchy.png') });

  // A governor slot opening promotes the episode and source-ready season, while
  // the show's missing episode continues to advertise its paused AI work.
  items[0].status = 'active';
  items[0].progress.phase = 'downloading';
  items[0].progress.rate = '2.5MiB';
  items[0].progress.eta = '4m';
  status.totals.activeItems = 1;
  status.totals.activePercent = 42;
  status.totals.activeRateBytesPerSecond = 2_500_000;
  await page.evaluate(() => window.dispatchEvent(new Event('torplex:refresh')));
  await expect(queued.locator('.chip')).toHaveText('Downloading');
  await expect(queued.locator('.item-rate > div').last()).toHaveText('2.5MiB');
  await expect(queued.locator('.item-eta > div').last()).toHaveText('4m');
  await expect(show.locator('.chip')).toHaveText('Search paused');
  await expect(show.locator('[data-role="detail"]')).toHaveText('1 downloading · 1 queued · 1 searching · 1 paused · 1 on hold');
  await expect(seasonOne.locator('[data-role="detail"]')).toHaveText('1 downloading · 1 queued · 0 searching');
  await expect(seasonOne.locator('.chip')).toHaveText('Downloading');
  await expect(page.locator('.manifest-row[data-address="S01E02"] .chip')).toHaveText('Queued');
  expect(errors).toEqual([]);
});

test('a mixed season advertises missing, searching, and unresolved sources ahead of its active downloads', async ({ page }) => {
  const { status, items, conversation } = await queuedFixture(page);
  const request = conversation.requests[0];
  request.status = 'working';
  const work = request.works[0];
  const missing = { key: 'S01E03', season: 1, episode: 3, title: 'Source still needed', status: 'missing' };
  work.units.push(missing);
  items[0].status = 'active';
  Object.assign(items[0].progress, { phase: 'downloading', rate: '2.5MiB', eta: '4m' });
  status.totals.activeItems = 1;
  status.totals.activeRateBytesPerSecond = 2_500_000;
  await page.goto(baseUrl!);
  await page.getByRole('button', { name: 'Expand Queue Test Series (2025)', exact: true }).click();
  await page.getByRole('button', { name: 'Expand Season 1', exact: true }).click();
  const show = page.locator('.manifest-row[data-address="LIB"]');
  const season = page.locator('.manifest-row[data-address="S/1"]');
  const activeLeaf = page.locator('.manifest-row[data-address="S01E01"]');
  const queuedLeaf = page.locator('.manifest-row[data-address="S01E02"]');
  const sourceLeaf = page.locator('.manifest-row[data-address="S01E03"]');
  const expectTransfersUnchanged = async () => {
    await expect(activeLeaf.locator('.chip')).toHaveText('Downloading');
    await expect(activeLeaf.locator('.item-rate > div').last()).toHaveText('2.5MiB');
    await expect(activeLeaf.locator('.item-eta > div').last()).toHaveText('4m');
    await expect(queuedLeaf.locator('.chip')).toHaveText('Queued');
    await expect(queuedLeaf.locator('[data-role="progress-label"]')).toHaveText('42% of source');
    await expect(queuedLeaf.locator('.item-rate > div').last()).toHaveText('—');
  };
  await expect(season.locator('.chip')).toHaveText('Finding sources');
  await expect(show.locator('.chip')).toHaveText('Finding sources');
  await expect(season.locator('[data-role="detail"]')).toHaveText('1 downloading · 1 queued · 1 searching');
  await expect(sourceLeaf.locator('.chip')).toHaveText('Waiting for a valid source');
  await expectTransfersUnchanged();

  request.searchTasks = [{ status: 'searching', workId: work.id, kind: 'episode', season: 1, episode: 3 }];
  await page.evaluate(() => window.dispatchEvent(new Event('torplex:refresh')));
  await expect(season.locator('.chip')).toHaveText('Searching');
  await expect(show.locator('.chip')).toHaveText('Searching');
  await expect(sourceLeaf.locator('.chip')).toHaveText('Checking sources');
  await expectTransfersUnchanged();

  missing.status = 'unresolved';
  request.searchTasks = [];
  await page.evaluate(() => window.dispatchEvent(new Event('torplex:refresh')));
  await expect(season.locator('.chip')).toHaveText('Unresolved');
  await expect(show.locator('.chip')).toHaveText('Unresolved');
  await expect(sourceLeaf.locator('.chip')).toHaveText('Unresolved');
  await expect(season.locator('[data-role="detail"]')).toHaveText('1 downloading · 1 queued · 0 searching · 1 unresolved');
  await expectTransfersUnchanged();

  missing.status = 'complete';
  await page.evaluate(() => window.dispatchEvent(new Event('torplex:refresh')));
  await expect(season.locator('.chip')).toHaveText('Downloading');
  await expect(show.locator('.chip')).toHaveText('Finding sources');
  await expect(season.locator('[data-role="detail"]')).toHaveText('1 downloading · 1 queued · 0 searching');
  await expectTransfersUnchanged();
});

test('an incomplete episode guide keeps aggregate status focused on AI work even when all known episodes have sources', async ({ page }) => {
  const { status, items, conversation } = await queuedFixture(page);
  const request = conversation.requests[0];
  request.status = 'working';
  const work = request.works[0];
  work.units = work.units.filter((unit: { season: number }) => unit.season === 1);
  work.requiredSeasons = [1];
  work.catalogComplete = false;
  items[0].status = 'active';
  Object.assign(items[0].progress, { phase: 'downloading', rate: '2.5MiB', eta: '4m' });
  status.totals.activeItems = 1;
  status.totals.activeRateBytesPerSecond = 2_500_000;
  await page.goto(baseUrl!);
  await page.getByRole('button', { name: 'Expand Queue Test Series (2025)', exact: true }).click();
  await page.getByRole('button', { name: 'Expand Season 1', exact: true }).click();
  const show = page.locator('.manifest-row[data-address="LIB"]');
  const season = page.locator('.manifest-row[data-address="S/1"]');
  for (const row of [show, season]) {
    await expect(row.locator('.chip')).toHaveText('Guide incomplete');
    await expect(row.locator('[data-role="detail"]')).toHaveText('1 downloading · 1 queued · 0 searching · guide incomplete');
  }
  await expect(page.locator('.manifest-row[data-address="S01E01"] .chip')).toHaveText('Downloading');
  await expect(page.locator('.manifest-row[data-address="S01E01"] .item-rate > div').last()).toHaveText('2.5MiB');
  await expect(page.locator('.manifest-row[data-address="S01E02"] .chip')).toHaveText('Queued');
  work.catalogComplete = true;
  await page.evaluate(() => window.dispatchEvent(new Event('torplex:refresh')));
  for (const row of [show, season]) await expect(row.locator('.chip')).toHaveText('Downloading');
});

test('Plex-complete entries without transfers can be cleared individually and in bulk without hiding unfinished work', async ({ page }) => {
  const { conversation } = await queuedFixture(page);
  const request = conversation.requests[0];
  const movies = ['Already In Plex', 'Another Finished Movie'].map((title, index) => ({
    id: `finished-movie-${index}`, title, year: 2025, type: 'movie', requiredSeasons: [], catalogComplete: true,
    units: [{ key: 'movie', title, status: 'complete', airdate: '2025-01-01' }],
  }));
  request.works.push(...movies);
  const dismiss = (work: typeof movies[number]) => {
    request.dismissedWorks ||= {};
    request.dismissedWorks[manifestWorkKey(work as any)] = { unitKeys: work.units.map(unit => unit.key), dismissedAt: new Date().toISOString() };
  };
  await page.route('**/api/session', route => route.fulfill({ json: { authenticated: true, user: { name: 'Synthetic operator' }, required: false } }));
  const individualCalls: unknown[] = [];
  let failIndividual = true;
  await page.route('**/api/ingest/clear-completed', async route => {
    expect(route.request().method()).toBe('POST');
    const body = route.request().postDataJSON();
    individualCalls.push(body);
    if (failIndividual) {
      failIndividual = false;
      await route.fulfill({ status: 503, json: { error: 'Synthetic clear failure. Please try again.' } });
      return;
    }
    expect(body).toEqual({ requestId: request.id, workId: movies[0].id });
    dismiss(movies[0]);
    await route.fulfill({ json: { cleared: 1 } });
  });
  let bulkCalls = 0;
  await page.route('**/api/torrents/clear-completed', async route => {
    expect(route.request().method()).toBe('POST');
    bulkCalls++;
    movies.forEach(dismiss);
    await route.fulfill({ json: { cleared: 0, clearedWorks: 1 } });
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(baseUrl!);
  const finished = page.locator('.manifest-row').filter({ has: page.locator('[data-role="title"]', { hasText: /^Already In Plex \(2025\)$/ }) });
  const other = page.locator('.manifest-row').filter({ has: page.locator('[data-role="title"]', { hasText: /^Another Finished Movie \(2025\)$/ }) });
  const queuedShow = page.getByRole('button', { name: 'Expand Queue Test Series (2025)', exact: true });
  const clearOne = page.getByRole('button', { name: 'Clear Already In Plex (2025) from downloads', exact: true });
  const clearAll = page.locator('#clearCompleted');
  await expect(finished.locator('[data-role="progress-label"]')).toHaveText('Available in Plex');
  await expect(finished.locator('[data-role="progress-label"]')).toHaveAttribute('title', 'Plex library entry and an existing compatible media file found');
  await expect(clearOne).toBeEnabled();
  await expect(clearAll).toHaveText('Clear Completed (2)');
  await expect(clearAll).toBeEnabled();
  await clearOne.click();
  await expect(page.getByRole('alert')).toHaveText('Synthetic clear failure. Please try again.');
  await expect(finished).toBeVisible();
  await expect(clearOne).toBeEnabled();
  await expect(clearAll).toHaveText('Clear Completed (2)');

  await clearOne.click();
  await expect(finished).toHaveCount(0);
  await expect(other).toHaveCount(1);
  await expect(clearAll).toHaveText('Clear Completed (1)');
  await expect(queuedShow).toHaveCount(1);
  await page.reload();
  await expect(finished).toHaveCount(0);
  await expect(other).toHaveCount(1);
  await expect(clearAll).toHaveText('Clear Completed (1)');
  await expect(clearAll).toBeEnabled();
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('Plex media stays in place.');
    await dialog.accept();
  });
  await clearAll.click();
  await expect(other).toHaveCount(0);
  await expect(clearAll).toHaveText('Clear Completed');
  await expect(clearAll).toBeDisabled();
  await expect(queuedShow).toHaveCount(1);
  await expect(page.locator('.item[data-item-id="ordinary-queued"]')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('.manifest-row')).toHaveCount(1);
  await expect(queuedShow).toHaveCount(1);
  expect(individualCalls).toHaveLength(2);
  expect(bulkCalls).toBe(1);
  expect(request.works).toHaveLength(3);
  expect(movies.every(work => work.units[0].status === 'complete')).toBe(true);
  expect(errors).toEqual([]);
});
