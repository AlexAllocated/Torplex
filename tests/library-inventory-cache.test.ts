import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invalidateLibraryInventoryCache, loadLibraryInventory } from "../src/lib/server/library-inventory";
import { qualityPresets } from "../src/lib/search-quality";
import { syncAcquisition } from "../src/lib/server/acquisition-sync";
import { createIngestRequest } from "../src/lib/server/ingest-store";

const originalFetch = globalThis.fetch;
const savedEnv = { PLEX_URL: process.env.PLEX_URL, PLEX_TOKEN: process.env.PLEX_TOKEN, BATCH_DIR: process.env.BATCH_DIR };
let root: string;
let mediaPath: string;
let scans: number;
let titles: string[];
let beforeScan: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "torplex-inventory-cache-"));
  mediaPath = join(root, "Film.mkv");
  await writeFile(mediaPath, "media");
  Object.assign(process.env, { PLEX_URL: "http://inventory.test:32400", PLEX_TOKEN: "fixture-token", BATCH_DIR: root });
  scans = 0; titles = ["Film"]; beforeScan = undefined;
  invalidateLibraryInventoryCache();
  globalThis.fetch = (async (input: unknown) => {
    const path = new URL(String(input)).pathname;
    if (path === "/library/sections") return Response.json({ MediaContainer: { Directory: [{ key: "1", type: "movie" }] } });
    if (path !== "/library/sections/1/all") throw new Error(`Unexpected request ${path}`);
    scans++;
    const entries = titles.map((title, index) => ({ ratingKey: String(index), title, year: 2001,
      Media: [{ videoCodec: "h264", videoResolution: "1080", Part: [{ file: mediaPath }] }] }));
    await beforeScan?.();
    return Response.json({ MediaContainer: { Metadata: entries } });
  }) as typeof fetch;
});

afterEach(async () => {
  invalidateLibraryInventoryCache();
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

test("deduplicates concurrent Plex scans, caches clones, and reads the queue fresh", async () => {
  const [one, two] = await Promise.all([loadLibraryInventory(), loadLibraryInventory()]);
  expect(scans).toBe(1);
  one.items[0].title = "Mutated by consumer";
  expect(two.items[0].title).toBe("Film");
  await writeFile(join(root, "manifest.json"), JSON.stringify({ items: [{ id: "queue", title: "Queue Only.1080p.x264", destination: { type: "movie", path: join(root, "Queue Only (2002)") } }] }));
  await writeFile(join(root, "state.json"), JSON.stringify({ items: { queue: { status: "active" } } }));
  const cached = await loadLibraryInventory();
  expect(cached.cached).toBe(true);
  expect(cached.items.some(item => item.title === "Queue Only")).toBe(true);
  expect(scans).toBe(1);
});

test("explicit refresh and profile changes do not reuse stale metadata", async () => {
  await loadLibraryInventory();
  titles = ["New Film"];
  expect((await loadLibraryInventory(undefined, undefined, { refresh: true })).items[0].title).toBe("New Film");
  await loadLibraryInventory(undefined, qualityPresets.maximum);
  expect(scans).toBe(3);
});

test("snapshots expire and the profile cache stays bounded", async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    await loadLibraryInventory();
    now += 16_000;
    await loadLibraryInventory();
    expect(scans).toBe(2);
    for (let maxSourceGiB = 1; maxSourceGiB <= 4; maxSourceGiB++) {
      await loadLibraryInventory(undefined, { ...qualityPresets.compatibility, maxSourceGiB });
    }
    await loadLibraryInventory();
    expect(scans).toBe(7); // The original key was evicted by four different profiles.
  } finally { Date.now = originalNow; }
});

test("failed Plex scans are never cached as usable inventory", async () => {
  beforeScan = async () => { throw new Error("Temporary Plex failure"); };
  expect((await loadLibraryInventory()).warnings).toHaveLength(1);
  beforeScan = undefined;
  expect((await loadLibraryInventory()).items[0].compatible).toBe(true);
  expect(scans).toBe(2);
});

test("cached positive paths cannot keep deleted media complete", async () => {
  expect((await loadLibraryInventory()).items[0].compatible).toBe(true);
  await rm(mediaPath);
  const result = await loadLibraryInventory();
  expect(result.cached).toBe(true);
  expect(result.items[0].compatible).toBe(false);
  expect(result.items[0].path).toBe("");
});

test("refresh invalidates an older in-flight result for all awaiting callers", async () => {
  let release!: () => void;
  let entered!: () => void;
  const enteredScan = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  beforeScan = async () => { entered(); await blocked; };
  const old = loadLibraryInventory();
  await enteredScan;
  beforeScan = undefined; titles = ["Fresh Film"];
  invalidateLibraryInventoryCache();
  const fresh = await loadLibraryInventory();
  release();
  expect(fresh.items[0].title).toBe("Fresh Film");
  expect((await old).items[0].title).toBe("Fresh Film");
  expect((await loadLibraryInventory()).items[0].title).toBe("Fresh Film");
  expect(scans).toBe(2);
});

test("one cancelled caller does not cancel another caller's shared scan", async () => {
  let release!: () => void;
  let entered!: () => void;
  const enteredScan = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  beforeScan = async () => { entered(); await blocked; };
  const controller = new AbortController();
  const cancelled = loadLibraryInventory(controller.signal);
  const remaining = loadLibraryInventory();
  await enteredScan;
  controller.abort(new Error("Caller stopped"));
  await expect(cancelled).rejects.toThrow("Caller stopped");
  release();
  expect((await remaining).items[0].title).toBe("Film");
  expect(scans).toBe(1);
});

test("sync verifies cached completion against a fresh scan before persisting it", async () => {
  await loadLibraryInventory();
  titles = []; // Plex no longer owns the item, even though the old path still exists.
  const request = await createIngestRequest("Find Film");
  request.works = [{ id: "film", title: "Film", year: 2001, type: "movie", requiredSeasons: [], searchQuery: "Film", notes: "",
    catalogComplete: true, units: [{ key: "movie", title: "Film", status: "missing" }] }];
  await syncAcquisition(request, new AbortController().signal);
  expect(scans).toBe(2);
  expect(request.works[0].units[0].status).toBe("missing");
});

test("failed completion verification cannot leak a cached positive into the agent object", async () => {
  await loadLibraryInventory();
  beforeScan = async () => { throw new Error("Plex unavailable"); };
  const request = await createIngestRequest("Find Film");
  request.works = [{ id: "film", title: "Film", year: 2001, type: "movie", requiredSeasons: [], searchQuery: "Film", notes: "",
    catalogComplete: true, units: [{ key: "movie", title: "Film", status: "missing" }] }];
  await expect(syncAcquisition(request, new AbortController().signal)).rejects.toThrow("Library verification unavailable");
  expect(request.works[0].units[0].status).toBe("missing");
});
