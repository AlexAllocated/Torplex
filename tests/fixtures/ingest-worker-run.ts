import { mock } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
const root = await mkdtemp(join(tmpdir(), "torplex-worker-"));
process.env.BATCH_DIR = root;
process.env.MOVIES_DIR = join(root, "Movies");
process.env.TV_DIR = join(root, "TV");
process.env.TORPLEX_INGEST_WORKER = "false";
const sourceA = "magnet:episode-one";
const sourceB = "magnet:episode-two";
const sourceC = "magnet:episode-two-alternative";
let inventory: any[] = [];
let discoveries = 0;
let enqueueCount = 0;
const work: any = { id: "show", title: "Example Show", year: 2015, type: "show", requiredSeasons: [1], searchQuery: "Example Show", notes: "", catalogComplete: true,
  units: [1, 2].map((episode) => ({ key: `S01E0${episode}`, title: `Episode ${episode}`, season: 1, episode, airdate: "2020-01-01", status: "missing" })) };
await writeFile(join(root, "manifest.json"), JSON.stringify({ items: [] }));
await writeFile(join(root, "state.json"), JSON.stringify({ items: {} }));
mock.module("../../src/lib/server/ingest-catalog", () => ({ buildIngestCatalog: async () => [structuredClone(work)] }));
mock.module("../../src/lib/server/library-inventory", () => ({ loadLibraryInventory: async () => ({ items: inventory, warnings: [] }) }));
mock.module("../../src/lib/server/torrent-search", () => ({collectIngestSearchDiagnostics:()=>[],searchSourcesFingerprint:()=>'test',
  collectIngestListings: async () => { throw new Error("Unexpected research"); },
  reviewIngestListings: async () => { throw new Error("Unexpected paid call"); },
  resolveIngestRequest: async () => ({ works: [work], qualityProfile: {}, unresolvedCriteria: [] }),
  discoverIngestSources: async (_work: any, gaps: any[], _quality: any, excluded: Set<string>, _progress: any, _signal: any, _packs: boolean, rejected: any, options: any) => {
    discoveries++;
    if (discoveries === 1) { assert.equal(gaps.length, 2); await rejected({ sourceUrl: "magnet:stale" }, "No live metadata"); await options.onVerified({sourceUrl:sourceA}); assert.equal(enqueueCount,1); await options.onVerified({sourceUrl:sourceB}); return [{ sourceUrl: sourceA }, { sourceUrl: sourceB }]; }
    assert.equal(gaps.length, 1); assert.equal(gaps[0].episode, 2); assert(excluded.has(sourceB)); assert(excluded.has("magnet:stale"));
    return excluded.has(sourceC) ? [] : [{ sourceUrl: sourceC }];
  },
}));
mock.module("../../src/lib/server/batch", () => ({
  root, buildStatus:async()=>({items:[],generatedAt:new Date().toISOString()}), prepareIngestProbeSource:async()=>{throw new Error("Unexpected probe");},
  inspectIngestSource: async (url: string) => {
    const episode = url === sourceA ? 1 : 2;
    return { payloadName: `Example Show S01E0${episode}`, files: [{ index: 1, path: `Example.Show.S01E0${episode}.mkv`, length: 100 }] };
  },
  enqueueIngestSource: async (input: any) => {
    enqueueCount++;
    const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
    const item = { id: input.id, sourceUrl: input.sourceUrl, ingest: { requestId: input.requestId, workId: input.workId, unitKeys: input.unitKeys } };
    manifest.items.push(item); await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    return item;
  },
}));
try {
  const { createIngestRequest, listIngestRequests, updateIngestRequest } = await import("../../src/lib/server/ingest-store");
  const { runIngestRequestOnce } = await import("../../src/lib/server/ingest-worker");
  const signal = new AbortController().signal;
  const created = await createIngestRequest("Example Show complete season one");
  delete created.agent;
  created.aiResearch = undefined;
  await updateIngestRequest(created.id, request => { delete request.agent; delete request.aiResearch; });
  await runIngestRequestOnce(created, signal);
  let saved = (await listIngestRequests())[0];
  assert.equal(enqueueCount, 2); assert.equal(saved.status, "working");
  assert.equal(saved.rejectedSources[0].sourceUrl, "magnet:stale");
  assert.deepEqual(saved.works[0].units.map((unit) => unit.status), ["queued", "queued"]);
  // A restart after queue persistence but before request persistence must recover sources, not enqueue again.
  await updateIngestRequest(saved.id, (request) => { request.sources = []; });
  saved = (await listIngestRequests())[0];
  await runIngestRequestOnce(saved, signal);
  saved = (await listIngestRequests())[0];
  assert.equal(saved.sources.length, 2); assert.equal(enqueueCount, 2); assert.equal(discoveries, 1);
  inventory = [{ id: "plex-show", title: work.title, year: 2015, type: "show", source: "plex", seasons: [1], compatibleSeasons: [1], episodes: [{ season: 1, episode: 1, compatible: true, path: "/one.mkv" }] }];
  await writeFile(join(root, "state.json"), JSON.stringify({ items: { [saved.sources[0].queueId]: { status: "completed" }, [saved.sources[1].queueId]: { status: "failed" } } }));
  await updateIngestRequest(saved.id, (request) => { request.nextAttemptAt = "2000-01-01"; });
  await runIngestRequestOnce((await listIngestRequests())[0], signal);
  saved = (await listIngestRequests())[0];
  assert.equal(enqueueCount, 3); assert.equal(saved.sources[2].sourceUrl, sourceC);
  assert.deepEqual(saved.works[0].units.map((unit) => unit.status), ["complete", "queued"]);
  // A completed queue item whose organized file vanished must become a gap again.
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  const lastItem = manifest.items.at(-1);
  lastItem.organize = { strategy: "routeFiles", files: [{ relativeDestination: "missing.mkv" }] };
  lastItem.destination = { path: root };
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
  await writeFile(join(root, "state.json"), JSON.stringify({ items: { [saved.sources[0].queueId]: { status: "completed" }, [saved.sources[1].queueId]: { status: "failed" }, [lastItem.id]: { status: "completed" } } }));
  await runIngestRequestOnce(saved, signal);
  saved = (await listIngestRequests())[0];
  assert.equal(saved.works[0].units[1].status, "missing");
  inventory[0].episodes.push({ season: 1, episode: 2, compatible: true, path: "/two.mkv" });
  await runIngestRequestOnce(saved, signal);
  saved = (await listIngestRequests())[0];
  assert.equal(saved.status, "complete"); assert.equal(enqueueCount, 3);
  // Approval and pause are checked before planning or queue writes.
  saved.status = "paused"; saved.works = [];
  await runIngestRequestOnce(saved, signal); assert.equal(enqueueCount, 3);
  console.log("PASS: automatic queueing, persisted restart recovery, alternate source retry, exact Plex completion, and pause");
} finally { await rm(root, { recursive: true, force: true }); }
