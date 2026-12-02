import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'torplex-queue-status-'));
process.env.BATCH_DIR = root;
process.env.MEDIA_ROOT = root;
process.env.TORPLEX_INGEST_WORKER = 'false';
// The real status builder is used, but this fixture must never contact live services.
globalThis.fetch = (() => { throw new Error('Unexpected network request'); }) as unknown as typeof fetch;

try {
  const ids = ['queued', 'new', 'zero', 'paused', 'command', 'replacement', 'bad-hold', 'active', 'complete', 'failed'];
  await mkdir(join(root, 'logs'));
  await mkdir(join(root, 'control', 'hold'), { recursive: true });
  const states = Object.fromEntries(ids.filter(id => id !== 'new').map(id => [id, {
    status: id === 'complete' ? 'completed' : id === 'active' ? 'active' : id === 'failed' ? 'failed' : 'pending',
    ...(id === 'paused' ? { pausedAt: '2026-10-25T12:00:00Z', controlReason: 'Wait until tonight' } : {}),
  }]));
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ items: ids.map(id => ({
    id, title: id, payloadName: `${id}.mkv`, totalBytes: 1000,
    destination: { type: 'movie', path: join(root, 'Movies', id) },
  })) }));
  await writeFile(join(root, 'state.json'), JSON.stringify({ items: states }));
  await writeFile(join(root, 'progress-snapshots.json'), JSON.stringify({
    queued: { downloadedBytes: 750, totalBytes: 1000, updatedAt: '2026-10-25T12:00:00Z' },
  }));
  for (const id of ['queued', 'zero', 'paused', 'command', 'replacement', 'bad-hold']) {
    await mkdir(join(root, 'staging', id), { recursive: true });
    await writeFile(join(root, 'logs', `${id}.log`),
      '[#abc 0B/1000B(0%) CN:8 SD:3 DL:2MiB ETA:4m] [Checksum:#abc 400B/1000B(40%)]\n');
  }
  await writeFile(join(root, 'logs', 'active.log'), '[#abc 500B/1000B(50%) CN:8 SD:3 DL:2MiB ETA:4m]\n');
  for (const [id, value] of [
    ['paused', { operation: 'pause-id', kind: 'operator-pause' }],
    ['command', { operation: 'command-id', kind: 'operator-command' }],
    ['replacement', { operation: 'replacement-id' }],
  ] as const) await writeFile(join(root, 'control', 'hold', id), JSON.stringify(value));
  await writeFile(join(root, 'control', 'hold', 'bad-hold'), '{interrupted');

  const { buildStatus } = await import('../../src/lib/server/batch');
  const status = await buildStatus({ includeSystemTelemetry: false, includeBatchLogTail: false, includeLogs: false });
  const byId = Object.fromEntries(status.items.map(item => [item.id, item]));
  for (const id of ['queued', 'new', 'zero']) {
    assert.equal(byId[id].status, 'pending');
    assert.equal(byId[id].queueState, 'queued');
    assert.equal(byId[id].queueReason, 'Waiting for an available download slot');
  }
  assert.equal(byId.queued.progress.downloadedBytes, 750);
  assert.equal(byId.queued.progress.percent, 75);
  assert.equal(byId.zero.progress.percent, 0);
  assert.equal(byId.paused.queueState, 'paused');
  assert.equal(byId.paused.queueReason, 'Paused by request');
  assert.equal(byId.paused.pausedAt, '2026-10-25T12:00:00Z');
  assert.equal(byId.paused.controlReason, 'Wait until tonight');
  for (const id of ['command', 'replacement', 'bad-hold']) {
    assert.equal(byId[id].queueState, 'held');
    assert.equal(byId[id].queueReason, 'Waiting for a download change to finish');
  }
  for (const id of ['queued', 'new', 'zero', 'paused', 'command', 'replacement', 'bad-hold']) {
    const progress = byId[id].progress;
    assert.equal(progress.phase, 'waiting');
    assert.equal(progress.rate, '');
    assert.equal(progress.rateBytesPerSecond, 0);
    assert.equal(progress.eta, '');
    assert.equal(progress.connections, 0);
    assert.equal(progress.seeders, 0);
  }
  assert.equal(byId.active.progress.rateBytesPerSecond, 2 * 1024 * 1024);
  assert.equal(byId.active.progress.connections, 8);
  assert.equal(byId.complete.status, 'completed');
  assert.equal(byId.complete.destinationExists, false);
  assert.equal(byId.complete.progress.percent, 100);
  for (const id of ['active', 'complete', 'failed']) {
    assert.equal(byId[id].queueState, undefined);
    assert.equal(byId[id].queueReason, undefined);
  }
  assert.equal(status.totals.activeItems, 1);
  assert.equal(status.totals.completedItems, 1);
  console.log('PASS: batch queue state');
} finally {
  await rm(root, { recursive: true, force: true });
}
