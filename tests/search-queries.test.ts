import { describe, expect, test } from "bun:test";
import { seriesSearchQueries } from "../src/lib/server/search-queries";

describe("series provider queries", () => {
  const title = "Halloween Baking Championship";
  const matches = (release: string, query: string) => query.toLowerCase().split(/\s+/)
    .every((term) => release.toLowerCase().includes(term));

  test("finds a season release without requiring the premiere year or both season spellings", () => {
    const release = `${title} S01 HULU WEBRip x264-ION10`;
    expect(matches(release, `${title} 2015 S01 Season 1`)).toBe(false);
    expect(matches(release, seriesSearchQueries(title, 1).primary)).toBe(true);
  });

  test("searches the spelled-out season independently", () => {
    const queries = seriesSearchQueries(title, 12);
    expect(matches(`${title} Season 12 1080p`, queries.primary)).toBe(false);
    expect(matches(`${title} Season 12 1080p`, queries.fallback)).toBe(true);
  });

  test("finds series packs with different range naming and supports title-only discovery", () => {
    const queries = seriesSearchQueries(title);
    expect(matches(`${title} Complete Seasons 1-10`, queries.primary)).toBe(true);
    expect(matches(`${title} S01-S10 1080p`, queries.fallback)).toBe(true);
  });
});
