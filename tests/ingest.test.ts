import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exactGuideShow, completeSeasonEpisodes } from "../src/lib/server/episode-guide";
import { episodeNumbersFromName, manifestEpisodeNumbers } from "../src/lib/server/episode-coverage";
import { planIngestFiles, safeIngestPath } from "../src/lib/server/ingest-files";
import { ingestVerificationFiles, organizeIngestFiles } from "../src/lib/server/ingest-organize";
import { catalogKey, requestIsComplete, type IngestWork, type IngestRequest } from "../src/lib/server/ingest-model";
import { reconcileIngest } from "../src/lib/server/ingest-reconcile";
import { withManifestLock } from "../src/lib/server/manifest-lock";

const work = (): IngestWork => ({ id: "show", title: "Example Show", year: 2015, type: "show", searchQuery: "Example Show", notes: "", requiredSeasons: [1], catalogComplete: true,
  units: [1, 2].map((episode) => ({ key: `S01E0${episode}`, title: `Episode ${episode}`, season: 1, episode, airdate: "2020-01-01", status: "missing" })) });
const request = (): IngestRequest => ({ id: "request-one", prompt: "Example Show", status: "working", approvedAt: "2020-01-01", createdAt: "2020-01-01", updatedAt: "2020-01-01", nextAttemptAt: "2020-01-01", qualityProfile: {} as any, works: [work()], sources: [], rejectedSources: [], progress: [], message: "" });

describe("catalog coverage", () => {
  test("resolves exact show and premiere year, rejecting ambiguous remakes", () => {
    const shows = [{ id: 1, name: "Example Show", premiered: "2015-01-01", url: "https://www.tvmaze.com/shows/1" }, { id: 2, name: "Example Show", premiered: "2020-01-01", url: "https://www.tvmaze.com/shows/2" }];
    expect(exactGuideShow(shows, "Example Show", 2015).id).toBe(1);
    expect(() => exactGuideShow(shows, "Example Show", null)).toThrow();
    expect(() => exactGuideShow(shows, "Wrong Show", 2015)).toThrow();
  });
  test("requires a finished, contiguous episode guide before claiming a full season", () => {
    const guide = { show: {} as any, seasons: [{ number: 1, episodeOrder: 2, endDate: "2020-01-02" }], episodes: [{ season: 1, number: 1, name: "One", airdate: "2020-01-01" }, { season: 1, number: 2, name: "Two", airdate: "2020-01-02" }] };
    expect(completeSeasonEpisodes(guide, 1, "2020-01-03").map((episode) => episode.number)).toEqual([1, 2]);
    expect(completeSeasonEpisodes({ ...guide, seasons: [{ ...guide.seasons[0], episodeOrder: 1 }] }, 1, "2020-01-03").map((episode) => episode.number)).toEqual([1, 2]);
    expect(() => completeSeasonEpisodes({ ...guide, seasons: [{ ...guide.seasons[0], episodeOrder: 3 }] }, 1, "2020-01-03")).toThrow();
    expect(() => completeSeasonEpisodes(guide, 1, "2020-01-02")).toThrow();
    expect(() => completeSeasonEpisodes({ ...guide, episodes: guide.episodes.slice(0, 1) }, 1)).toThrow();
  });
  test("parses multi-episode releases and uses actual manifest coverage", () => {
    expect(episodeNumbersFromName("Show.S01E01E02.mkv")).toEqual([{ season: 1, episode: 1 }, { season: 1, episode: 2 }]);
    expect(episodeNumbersFromName("Show S01E01-E03").map((entry) => entry.episode)).toEqual([1, 2, 3]);
    expect(manifestEpisodeNumbers({ payloadName: "Show S01E01", sampleFiles: ["Show.S01E02.mkv"] })).toEqual([{ season: 1, episode: 2 }]);
    expect(manifestEpisodeNumbers({ payloadName: "Show S01E01", sampleFiles: ["readme.txt"] })).toEqual([]);
  });
  test("partial Plex seasons and queued torrents do not satisfy the request", () => {
    const req = request();
    const queue = [{ id: "download", sourceUrl: "magnet:example", ingest: { requestId: req.id, workId: "show", unitKeys: ["S01E02"] } }];
    reconcileIngest(req, [{ id: "plex", title: "Example Show", year: 2015, type: "show", source: "plex", status: "in library", seasons: [1], compatibleSeasons: [1], episodes: [{ season: 1, episode: 1, compatible: true, path: "/video.mkv" }] }], queue, { download: { status: "active" } });
    expect(req.works[0].units.map((unit) => unit.status)).toEqual(["complete", "downloading"]);
    expect(requestIsComplete(req.works)).toBe(false);
    expect(req.sources[0].queueId).toBe("download");
    req.works[0].units[1].status = "complete";
    expect(requestIsComplete(req.works)).toBe(true);
    req.works[0].catalogComplete = false;
    expect(requestIsComplete(req.works)).toBe(false);
  });
  test("overlapping requests share an active queue item without trusting it as complete", () => {
    const req = request();
    reconcileIngest(req, [], [{ id: "shared", sourceUrl: "magnet:shared", ingest: { requestId: "another-request", workId: "another-work", catalogKey: catalogKey(req.works[0]), unitKeys: ["S01E01"] } }], { shared: { status: "active" } });
    expect(req.sources[0].workId).toBe("show");
    expect(req.works[0].units.map((unit) => unit.status)).toEqual(["downloading", "missing"]);
  });
  test("failed downloads re-open gaps; missing files are not owned", () => {
    const req = request();
    const queue = [{ id: "download", ingest: { requestId: req.id, workId: "show", unitKeys: ["S01E01"] } }];
    reconcileIngest(req, [{ id: "plex", title: "Example Show", year: 2015, type: "show", source: "plex", status: "in library", seasons: [1], episodes: [{ season: 1, episode: 1, compatible: true, path: "" }] }], queue, { download: { status: "failed" } });
    expect(req.works[0].units.map((unit) => unit.status)).toEqual(["missing", "missing"]);
  });
});

describe("automatic file planning", () => {
  test("selects only missing approved episodes, preserving captions and canonical naming", () => {
    const target = work(); target.units[0].status = "complete";
    const plan = planIngestFiles(target, { payloadName: "Example Show S01", files: [
      { index: 1, path: "Example.Show.S01E01.mkv", length: 100 },
      { index: 2, path: "Example.Show.S01E02.mkv", length: 100 },
      { index: 3, path: "Example.Show.S01E02.en.srt", length: 10 },
      { index: 4, path: "Example.Show.S02E01.mkv", length: 100 },
      { index: 5, path: "sample.mkv", length: 1 },
      { index: 6, path: "installer.exe", length: 1 },
    ] });
    expect(plan.selectedFiles).toEqual([2, 3]);
    expect(plan.unitKeys).toEqual(["S01E02"]);
    expect(plan.routes[0].relativeDestination).toBe("Season 01/Example Show - S01E02 - Episode 2.mkv");
    expect(plan.routes[1].relativeDestination).toEndWith(".en.srt");
  });
  test("rejects traversal and wrong-title manifests", () => {
    expect(() => safeIngestPath("../outside.mkv")).toThrow();
    expect(() => safeIngestPath("/outside.mkv")).toThrow();
    expect(() => planIngestFiles(work(), { payloadName: "Other Show", files: [{ index: 1, path: "Example.Show.S01E01.mkv", length: 100 }] })).toThrow();
  });
  test("single episodes remain partial coverage, while a combined file can fill two exact gaps", () => {
    const one = planIngestFiles(work(), { payloadName: "Example Show S01E01", files: [{ index: 1, path: "Example.Show.S01E01.mkv", length: 100 }] });
    expect(one.unitKeys).toEqual(["S01E01"]);
    const two = planIngestFiles(work(), { payloadName: "Example Show S01E01E02", files: [{ index: 1, path: "Example.Show.S01E01E02.mkv", length: 100 }] });
    expect(two.unitKeys).toEqual(["S01E01", "S01E02"]);
  });
});

describe("durable media organization", () => {
  test("a catalog mismatch stays incomplete without blocking known episodes or other seasons", async () => {
    const child = Bun.spawn([process.execPath, "tests/fixtures/ingest-catalog-run.ts"], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(errors).toBe(""); expect(code).toBe(0); expect(output).toContain("PASS: uncertain season");
  });
  test("only one acquisition can be active across concurrent creation and resume", async () => {
    const child = Bun.spawn([process.execPath, "tests/fixtures/single-acquisition-run.ts"], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(errors).toBe(""); expect(code).toBe(0); expect(output).toContain("PASS: one active acquisition");
  });
  test("catalog retries and interrupted planning never automatically repeat paid AI calls", async () => {
    const child = Bun.spawn([process.execPath, "tests/fixtures/ingest-planning-budget-run.ts"], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(errors).toBe(""); expect(code).toBe(0); expect(output).toContain("PASS: saved planning output");
  });
  test("AI research is bounded and saved for free background retries", async () => {
    const child = Bun.spawn([process.execPath, "tests/fixtures/ingest-research-run.ts"], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(errors).toBe(""); expect(code).toBe(0); expect(output).toContain("PASS: AI compares real listings");
  });
  test("runs the request lifecycle through restart recovery and a failed-source replacement", async () => {
    const child = Bun.spawn([process.execPath, "tests/fixtures/ingest-worker-run.ts"], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(errors).toBe("");
    expect(code).toBe(0);
    expect(output).toContain("PASS: automatic queueing");
  });
  test("resumes after individual file moves and never overwrites unrelated media", async () => {
    const root = await mkdtemp(join(tmpdir(), "torplex-organize-"));
    try {
      const source = join(root, "source"); const destination = join(root, "library"); const receipts = join(root, "receipts");
      await mkdir(source); await mkdir(destination);
      await writeFile(join(source, "one.mkv"), "one"); await writeFile(join(source, "two.mkv"), "two");
      await writeFile(join(destination, "two.mkv"), "old");
      const routes = ["one", "two"].map((name) => ({ sourcePath: `${name}.mkv`, relativeDestination: `${name}.mkv`, length: 3 }));
      await expect(organizeIngestFiles(source, destination, receipts, routes)).rejects.toThrow("differs");
      expect(await ingestVerificationFiles(source, destination, receipts, routes)).toEqual([join(destination, "one.mkv"), join(source, "two.mkv")]);
      expect(await readFile(join(destination, "two.mkv"), "utf8")).toBe("old");
      await rm(join(destination, "two.mkv"));
      await organizeIngestFiles(source, destination, receipts, routes);
      expect(await readFile(join(destination, "one.mkv"), "utf8")).toBe("one");
      expect(await readFile(join(destination, "two.mkv"), "utf8")).toBe("two");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test("rejects a destination symlink escaping the library", async () => {
    const root = await mkdtemp(join(tmpdir(), "torplex-organize-"));
    try {
      await mkdir(join(root, "source")); await mkdir(join(root, "library")); await mkdir(join(root, "outside"));
      await writeFile(join(root, "source/one.mkv"), "one"); await symlink(join(root, "outside"), join(root, "library/Season 01"));
      await expect(organizeIngestFiles(join(root, "source"), join(root, "library"), join(root, "receipts"), [{ sourcePath: "one.mkv", relativeDestination: "Season 01/one.mkv", length: 3 }])).rejects.toThrow("escapes");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test("serializes concurrent manifest updates without losing additions", async () => {
    const root = await mkdtemp(join(tmpdir(), "torplex-lock-"));
    try {
      await writeFile(join(root, "manifest.json"), "[]");
      await Promise.all(Array.from({ length: 8 }, (_, index) => withManifestLock(root, async () => {
        const list = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
        await new Promise((resolve) => setTimeout(resolve, 2));
        list.push(index); await writeFile(join(root, "manifest.json"), JSON.stringify(list));
      })));
      expect(JSON.parse(await readFile(join(root, "manifest.json"), "utf8")).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
