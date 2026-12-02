import { expect, test, type Page } from '@playwright/test';
import { conversationFixture } from './fixtures/conversation-ui';

const baseUrl = process.env.TORPLEX_E2E_MOCK_URL;
test.beforeEach(() => test.skip(!baseUrl, 'TORPLEX_E2E_MOCK_URL is required; all media telemetry in this test is synthetic.'));

const episodeKeys = ['S01E01', 'S01E02', 'S01E13', 'S02E01', 'S01E03', 'S02E02'];
const sourceUnits = [
  ['episode-one', ['S01E01']],
  ['episode-two', ['S01E02']],
  ['episode-thirteen', ['S01E13']],
  ['season-two-one', ['S02E01']],
  ['shared-pack', ['S01E03', 'S02E02']],
] as const;

async function seriesFixture(page: Page) {
  const conversation = await conversationFixture(page);
  const units = episodeKeys.map(key => ({
    key, season: Number(key.slice(1, 3)), episode: Number(key.slice(4)),
    title: `Synthetic episode ${key}`, status: 'downloading',
  }));
  conversation.requests = [{
    id: 'tactical-series-request', status: 'working', prompt: 'Synthetic full series', updatedAt: new Date().toISOString(),
    sources: sourceUnits.map(([queueId, unitKeys]) => ({ queueId, workId: 'tactical-series', unitKeys })),
    works: [{
      id: 'tactical-series', title: 'Tactical Test Series', year: 2025, type: 'show',
      allSeasons: true, requiredSeasons: [1, 2], catalogComplete: true, units,
    }],
  }];
  const items = sourceUnits.map(([id, unitKeys], index) => ({
    id, title: `Tactical Test Series ${unitKeys.join(' + ')}`,
    totalBytes: 2_000_000_000, status: 'active',
    ingest: { requestId: 'tactical-series-request', workId: 'tactical-series', unitKeys },
    progress: { percent: 25 + index, downloadedBytes: 500_000_000, totalBytes: 2_000_000_000, rate: `${index + 1}.2MiB`, eta: '10m', phase: 'downloading' },
  }));
  const locations = [
    ['Canada', 'CA', 'Toronto', 43.6532, -79.3832],
    ['Netherlands', 'NL', 'Amsterdam', 52.3676, 4.9041],
    ['Japan', 'JP', 'Tokyo', 35.6762, 139.6503],
    ['Australia', 'AU', 'Sydney', -33.8688, 151.2093],
    ['Brazil', 'BR', 'Sao Paulo', -23.5505, -46.6333],
  ] as const;
  const status = {
    generatedAt: new Date().toISOString(),
    disk: { size: '3.6 TiB', used: '1.4 TiB', available: '2.2 TiB', usePercent: '39%' },
    totals: { totalItems: items.length, activeItems: items.length, completedItems: 0, percent: 25, activePercent: 25, activeEta: '10m', activeRateBytesPerSecond: 15_000_000, totalBytes: 10_000_000_000, doneBytes: 2_500_000_000 },
    items,
    swarm: {
      updatedAt: new Date().toISOString(),
      origin: { label: 'PI', city: 'Salt Lake City', country: 'United States', countryCode: 'US', lat: 40.7608, lon: -111.891, lookupStatus: 'mapped' },
      relay: { label: 'VPN TUNNEL', city: 'Mexico City', country: 'Mexico', countryCode: 'MX', lat: 19.4326, lon: -99.1332, lookupStatus: 'mapped' },
      vpn: { connected: true, verified: true, required: true, failClosed: true, provider: 'Synthetic VPN', interface: 'wg0', exit: { city: 'Mexico City', country: 'Mexico' }, message: 'Synthetic route verified' },
      peers: locations.map(([country, countryCode, city, lat, lon], index) => ({
        peerKey: `fixture-peer-${index}`, itemId: items[index].id, ip: `192.0.2.${index + 1}`, port: 50000 + index,
        country, countryCode, city, org: 'Synthetic peer', lat, lon, active: true, probing: false,
        receiveRateBps: (index + 1) * 1_000_000,
      })),
      activeCount: items.length, probingCount: 0, inactiveCount: 0, aria2Seeders: 15, aria2Connections: 15,
    },
    batchLogTail: 'SYNTHETIC TACTICAL TELEMETRY',
  };
  await page.route('**/api/status{,?*}', route => route.fulfill({ json: status }));
  await page.route('**/api/events{,?*}', route => route.fulfill({
    contentType: 'text/event-stream', headers: { 'cache-control': 'no-cache' },
    body: `retry: 200\nevent: status\ndata: ${JSON.stringify(status)}\n\n`,
  }));
  return { conversation, status, units };
}

async function identity(page: Page, selector: string) {
  return page.locator(selector).first().evaluate(element => ({
    shape: element.getAttribute('data-shape'),
    season: element.getAttribute('data-season'),
    rgb: getComputedStyle(element).getPropertyValue('--tactical-rgb').trim(),
    mask: getComputedStyle(element).getPropertyValue('--tactical-mask').trim(),
  }));
}

const episodeMarker = (key: string) => `.manifest-row[data-address="${key}"] .episode-tactical-marker`;
const mapMarker = (id: string) => `.map-peer-marker[data-transfer-id="${id}"]`;

test('season colors and episode glyphs stay consistent across the manifest, map, queue updates, and phone layout', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const { status, units } = await seriesFixture(page);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(baseUrl!);
  await page.getByRole('button', { name: 'Expand Tactical Test Series (2025)', exact: true }).click();
  for (const season of [1, 2]) await page.getByRole('button', { name: `Expand Season ${season}`, exact: true }).click();
  await expect(page.locator('.episode-tactical-marker')).toHaveCount(6);
  const before = Object.fromEntries(await Promise.all(episodeKeys.map(async key => [key, await identity(page, episodeMarker(key))])));
  for (const key of episodeKeys) {
    expect(before[key].shape).toBeTruthy();
    expect(before[key].mask).toContain('svg');
    await expect(page.locator(episodeMarker(key))).toHaveAttribute('data-episode', String(Number(key.slice(4))));
  }
  expect(before.S01E01.rgb).toBe(before.S01E02.rgb);
  expect(before.S01E01.rgb).toBe(before.S01E13.rgb);
  expect(before.S01E01.rgb).not.toBe(before.S02E01.rgb);
  expect(new Set(['S01E01', 'S01E02', 'S01E13'].map(key => before[key].shape)).size).toBe(3);
  expect(before.S01E01.shape).toBe(before.S02E01.shape);
  // The compound episode glyph must actually contain more geometry than a single symbol.
  const singleMask = decodeURIComponent(before.S01E01.mask);
  const compoundMask = decodeURIComponent(before.S01E13.mask);
  const geometryCount = (svg: string) => [...svg.matchAll(/\bd="([^"]+)"/g)].reduce((count, match) => count + (match[1].match(/[Mm]/g) || []).length, 0)
    + (svg.match(/<(?:circle|ellipse|polygon|rect|polyline|use)\b/g) || []).length;
  expect(geometryCount(compoundMask)).toBeGreaterThan(geometryCount(singleMask));
  for (const season of [1, 2]) {
    const swatch = `.manifest-row[data-address="S/${season}"] .season-color[data-season="${season}"]`;
    await expect(page.locator(swatch)).toBeVisible();
    expect((await identity(page, swatch)).rgb).toBe(before[`S0${season}E01`].rgb);
  }

  await page.locator('#tactical').scrollIntoViewIfNeeded();
  await expect(page.locator('#tactical')).toHaveAttribute('data-map-rendering', 'running');
  await expect(page.locator('.tactical-legend')).toContainText('Color = season');
  await expect(page.locator('.tactical-legend')).toContainText('Shape = episode');
  await expect(page.locator('.tactical-legend')).toContainText('Packs cycle through included episodes');
  for (const season of [1, 2]) await expect(page.locator(`.tactical-legend .season-color[data-season="${season}"]`)).toBeVisible();
  for (const [id, keys] of sourceUnits.filter(([, keys]) => keys.length === 1)) {
    await expect(page.locator(mapMarker(id))).toHaveCount(1);
    await expect.poll(() => identity(page, mapMarker(id))).toEqual(before[keys[0]]);
  }
  await expect(page.locator(`${mapMarker('shared-pack')}[data-season="1"]`)).toHaveCount(1);
  await expect(page.locator(`${mapMarker('shared-pack')}[data-season="2"]`)).toHaveCount(1);

  const seasonPixels = () => page.locator('#worldCanvas').evaluate((canvas: HTMLCanvasElement, colors: string[]) => {
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    return colors.map(color => {
      const rgb = color.split(',').map(Number);
      let count = 0;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (pixels[offset + 3] < 100) continue;
        if (rgb.every((channel, index) => Math.abs(pixels[offset + index] - channel) <= 12)) count++;
      }
      return count;
    });
  }, [before.S01E01.rgb, before.S02E01.rgb]);
  await expect.poll(async () => Math.min(...await seasonPixels())).toBeGreaterThan(8);
  await page.locator('#tactical').screenshot({ path: testInfo.outputPath('tactical-seasons-desktop.png') });

  // Completing and reordering transfers must never reassign remaining episode identities.
  status.items.find(item => item.id === 'episode-one')!.status = 'completed';
  status.items.reverse();
  status.swarm.peers = status.swarm.peers.filter(peer => peer.itemId !== 'episode-one').reverse();
  status.swarm.activeCount--;
  status.totals.activeItems--;
  status.totals.completedItems++;
  units.find(unit => unit.key === 'S01E01')!.status = 'complete';
  await page.evaluate(() => window.dispatchEvent(new Event('torplex:refresh')));
  await expect(page.locator('.manifest-row[data-address="S01E01"]')).toHaveClass(/completed/);
  for (const key of episodeKeys) expect(await identity(page, episodeMarker(key))).toEqual(before[key]);
  for (const [id, keys] of sourceUnits.filter(([id, keys]) => id !== 'episode-one' && keys.length === 1)) {
    await expect.poll(() => identity(page, mapMarker(id))).toEqual(before[keys[0]]);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['galaxy', 'intrepid']) {
    await page.evaluate(theme => {
      localStorage.setItem('torplex:interface-theme', theme);
      document.documentElement.dataset.interfaceTheme = theme;
      window.dispatchEvent(new Event('torplex:interface-theme'));
    }, theme);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.locator('#tactical').scrollIntoViewIfNeeded();
    await expect(page.locator('.tactical-legend')).toBeVisible();
    const legendFits = await page.locator('.tactical-legend').evaluate(element => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= document.documentElement.clientWidth;
    });
    expect(legendFits).toBe(true);
    await expect.poll(async () => Math.min(...await seasonPixels())).toBeGreaterThan(8);
  }
  await page.locator('#tactical').screenshot({ path: testInfo.outputPath('tactical-seasons-mobile.png') });
  expect(errors).toEqual([]);
});
