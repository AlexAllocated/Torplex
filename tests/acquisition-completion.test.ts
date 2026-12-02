import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestDownloadControl, waitForDownloadControl } from '../src/lib/server/acquisition-transfer-control';

async function until(predicate: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Runner completion fixture timed out');
}

async function fixture(states: Record<string, Record<string, string>>) {
  const root = await mkdtemp(join(tmpdir(), 'torplex-completion-'));
  const bin = join(root, 'bin');
  let runner: ReturnType<typeof Bun.spawn> | undefined;
  const destination = (id: string) => join(root, 'Movies', id);
  const readState = async () => JSON.parse(await readFile(join(root, 'state.json'), 'utf8'));
  const readLog = () => readFile(join(root, 'batch.log'), 'utf8').catch(() => '');
  const downloads = async () => (await readFile(join(root, 'download-calls'), 'utf8').catch(() => ''))
    .trim().split('\n').filter(Boolean);
  await mkdir(bin);
  await mkdir(join(root, 'torrents'));
  await writeFile(join(root, 'torrents', 'fixture.torrent'), 'fixture descriptor');
  // Keep the real scheduler and organizer, but record downloads locally instead of contacting a swarm.
  await writeFile(join(bin, 'aria2c'), `#!${process.execPath}
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const dir = process.argv.find(arg => arg.startsWith('--dir=')).slice(6);
appendFileSync(join(process.env.BATCH_DIR, 'download-calls'), basename(dir) + '\\n');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'movie.mp4'), 'data');
`);
  await chmod(join(bin, 'aria2c'), 0o755);
  const item = (id: string) => ({
    id, title: id, torrentFile: 'fixture.torrent', payloadName: 'movie.mp4', totalBytes: 4,
    fileCount: 1, selectFiles: [1], selectedPaths: ['movie.mp4'],
    destination: { type: 'movie', path: destination(id) },
    organize: { strategy: 'routeFiles', files: [{ sourcePath: 'movie.mp4', relativeDestination: 'movie.mp4', length: 4 }] },
    postDownload: {
      verifyStreams: false, scanForMalware: false, ensureEnglishSubtitles: false,
      verifyCanonicalMetadata: false, verifyArtwork: false, validateMetadataWithAi: false, refreshPlex: false,
    },
  });
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ items: Object.keys(states).map(item) }));
  await writeFile(join(root, 'state.json'), JSON.stringify({ items: states }));
  const stop = async () => {
    if (!runner) return;
    runner.kill('SIGTERM');
    await runner.exited;
    const errors = runner.stderr instanceof ReadableStream ? await new Response(runner.stderr).text() : '';
    runner = undefined;
    if (errors.trim()) console.error(errors);
  };
  return {
    root, destination, readState, readLog, downloads, stop,
    start() {
      runner = Bun.spawn([process.execPath, join(process.cwd(), 'run-batch.ts')], {
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, BATCH_DIR: root, MEDIA_ROOT: root,
          MOVIES_DIR: join(root, 'Movies'), TV_DIR: join(root, 'TV'), MEDIA_CHOWN: '',
          TORPLEX_REQUIRE_VPN: 'false', TORPLEX_VPN_INTERFACE: '', MAX_CONCURRENT_DOWNLOADS: '0',
          ADAPTIVE_CONCURRENCY: 'false', TORPLEX_INGEST_WORKER: 'false',
        },
        stdout: 'pipe', stderr: 'pipe',
      });
    },
    async cleanup() { await stop(); await rm(root, { recursive: true, force: true }); },
  };
}

test('deleting fulfilled media never requeues it, including after the runner restarts', async () => {
  const completedAt = '2026-10-24T18:00:00Z';
  const f = await fixture({ watched: { status: 'completed', completedAt } });
  try {
    await mkdir(f.destination('watched'), { recursive: true });
    await writeFile(join(f.destination('watched'), 'movie.mp4'), 'data');
    f.start();
    await until(async () => (await f.readLog()).includes('Batch idle'));
    await rm(f.destination('watched'), { recursive: true });
    // Observe at least one complete scheduler interval after deleting from the library.
    await new Promise(resolve => setTimeout(resolve, 2_300));
    expect((await f.readState()).items.watched).toEqual({ status: 'completed', completedAt });
    expect(await f.downloads()).toEqual([]);
    expect(existsSync(f.destination('watched'))).toBe(false);

    await f.stop();
    f.start();
    await until(async () => (await f.readLog()).split('Batch idle').length === 3);
    await new Promise(resolve => setTimeout(resolve, 2_300));
    expect((await f.readState()).items.watched).toEqual({ status: 'completed', completedAt });
    expect(await f.downloads()).toEqual([]);
    expect(existsSync(f.destination('watched'))).toBe(false);
    expect(await f.readLog()).not.toContain('Re-queued');
  } finally { await f.cleanup(); }
}, 20_000);

test('unfinished downloads and imports still recover, and an explicit failed-download retry still runs', async () => {
  const f = await fixture({
    interrupted: { status: 'active' },
    importing: { status: 'organizing', importStartedAt: '2026-10-24T18:00:00Z', payloadStatus: 'complete' },
    requested: { status: 'pending' },
    retry: { status: 'failed', failedAt: '2026-10-24T18:00:00Z', error: 'Previous transfer failed' },
  });
  try {
    await mkdir(join(f.root, 'staging', 'importing'), { recursive: true });
    await writeFile(join(f.root, 'staging', 'importing', 'movie.mp4'), 'data');
    f.start();
    await until(async () => {
      const state = await f.readState();
      return ['interrupted', 'importing', 'requested'].every(id => state.items[id]?.status === 'completed');
    });
    expect((await f.readState()).items.retry.status).toBe('failed');
    expect((await f.downloads()).sort()).toEqual(['interrupted', 'requested']);
    expect(await f.readLog()).toContain('Recovered 2 interrupted item(s) to pending');
    expect(await f.readLog()).toContain('Reusing completed staged payload for importing');

    const command = await requestDownloadControl(f.root, 'retry', 'retry', 'User explicitly requested another attempt');
    await waitForDownloadControl(f.root, command, undefined, 10_000);
    await until(async () => (await f.readState()).items.retry.status === 'completed');
    expect((await f.downloads()).sort()).toEqual(['interrupted', 'requested', 'retry']);
    for (const id of ['interrupted', 'importing', 'requested', 'retry']) {
      expect(await readFile(join(f.destination(id), 'movie.mp4'), 'utf8')).toBe('data');
      expect((await f.readState()).items[id].importStartedAt).toBeUndefined();
    }
  } finally { await f.cleanup(); }
}, 20_000);
