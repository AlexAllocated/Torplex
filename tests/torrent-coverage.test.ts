import { describe, expect, test } from "bun:test";
import { coversSeasons, isEpisodeOnlyManifest, isEpisodeRelease, packScopeMismatch, seasonNumbersFromManifest } from "../src/lib/server/torrent-coverage";

describe("torrent season coverage", () => {
  test("expands complete-series ranges", () => {
    expect(seasonNumbersFromManifest("Daredevil S01-S03 Complete", [])).toEqual([1, 2, 3]);
    expect(seasonNumbersFromManifest("Series Seasons 1-4", [])).toEqual([1, 2, 3, 4]);
  });

  test("collects seasons from the entire manifest", () => {
    expect(seasonNumbersFromManifest("Series Complete", [
      "Season 01/Series.S01E01.mkv",
      "Season 02/Series.S02E01.mkv",
      "Series.S03E01.mkv",
    ])).toEqual([1, 2, 3]);
  });

  test("reports exact requested coverage", () => {
    expect(coversSeasons([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(coversSeasons([1, 3], [1, 2, 3])).toBe(false);
  });

  test("does not mistake an episode for the season it belongs to", () => {
    for (const name of ["Show.S11E01.1080p", "Show.S11E01E02.1080p", "Show S11 E01 720p", "Show 11x01", "Show Season 11 Episode 1"]) {
      expect(isEpisodeRelease(name)).toBe(true);
      expect(packScopeMismatch(name, [11], true)).toBe("episode");
    }
    expect(packScopeMismatch("Show S11 1080p WEBRip", [11], true)).toBeNull();
    expect(packScopeMismatch("Show Season 11 Complete", [11], true)).toBeNull();
  });

  test("rejects a season-labelled release whose manifest only contains one episode", () => {
    expect(isEpisodeOnlyManifest("Show S11 Complete", ["Show.S11E01.mkv", "sample.mkv", "info.txt"])).toBe(true);
    expect(isEpisodeOnlyManifest("Show.S11E01.1080p", ["video.mkv"])).toBe(true);
    expect(isEpisodeOnlyManifest("Show S11 Complete", ["Show.S11E01.mkv", "Show.S11E02.mkv"])).toBe(false);
  });

  test("rejects known wrong pack coverage before spending the metadata budget", () => {
    expect(packScopeMismatch("Show S04 HULU WEBRip", [11], true)).toBe("season");
    expect(packScopeMismatch("Show S01-S04 Complete", [1, 2, 3, 4], false)).toBeNull();
    expect(packScopeMismatch("Show S01-S04 Complete", [1, 2, 3, 4, 5], false)).toBe("season");
    expect(packScopeMismatch("Show S01-S04 Complete", [4], true)).toBe("season");
    expect(packScopeMismatch("Show Complete", [1, 2, 3], false)).toBeNull();
  });
});
