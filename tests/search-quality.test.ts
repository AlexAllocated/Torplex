import { describe, expect, test } from "bun:test";
import { assessManifestQuality, assessPlexMediaQuality, assessSearchQuality, normalizeQualityProfile, qualityPresets, qualityView, searchQualityIsUsable } from "../src/lib/search-quality";

describe("search quality profiles", () => {
  test("normalizes preset and custom profiles", () => {
    expect(normalizeQualityProfile(undefined)).toEqual(qualityPresets.compatibility);
    expect(normalizeQualityProfile({ preset: "compatibility" })).toEqual(qualityPresets.compatibility);
    expect(normalizeQualityProfile({ preset: "balanced", maximumResolution: 1080 }).preset).toBe("custom");
  });

  test("enforces explicit constraints and scores preferences", () => {
    const profile = qualityPresets.compatibility;
    expect(assessSearchQuality(profile, "Film.2160p.HDR.x265", 4 * 1024 ** 3).allowed).toBe(false);
    expect(assessSearchQuality(profile, "Film.1080p.x265", 4 * 1024 ** 3).violations)
      .toContain("H265 does not match the H264 codec requirement");
    expect(assessSearchQuality(profile, "Film.1080p.x264", 4 * 1024 ** 3).score)
      .toBeGreaterThan(assessSearchQuality(profile, "Film.720p.x265", 4 * 1024 ** 3).score);
    expect(assessSearchQuality(profile, "Film.1080p.WEB-DL", 4 * 1024 ** 3).allowed).toBe(false);
    expect(assessSearchQuality(profile, "Film.1080p.x264.10bit", 4 * 1024 ** 3).allowed).toBe(false);
  });

  test("keeps unknown codec candidates reviewable while rejecting confirmed conflicts", () => {
    const profile = qualityPresets.compatibility;
    expect(searchQualityIsUsable(assessSearchQuality(profile, "Babylon 5 Complete Series", 40 * 1024 ** 3))).toBe(true);
    expect(searchQualityIsUsable(assessSearchQuality(profile, "Babylon 5 Complete Series x265", 40 * 1024 ** 3))).toBe(false);
  });

  test("uses Plex stream metadata to identify direct-play replacements", () => {
    const profile = qualityPresets.compatibility;
    expect(assessPlexMediaQuality(profile, { videoCodec: "h264", videoResolution: "1080", file: "Film.mkv" }).allowed).toBe(true);
    expect(assessPlexMediaQuality(profile, { videoCodec: "hevc", videoResolution: "1080", file: "Film.mp4" }).allowed).toBe(false);
    expect(assessPlexMediaQuality(profile, { videoCodec: "h264", videoResolution: "2160", file: "Film.mp4" }).allowed).toBe(false);
    expect(assessPlexMediaQuality(profile, { videoCodec: "h264", videoResolution: "4k", file: "Film.mp4" }).resolution).toBe(2160);
    expect(assessPlexMediaQuality(profile, { videoCodec: "h264" }).status).toBe("needs_inspection");
  });

  test("distinguishes unknown evidence from known incompatibility in exported tool views", () => {
    const unknown = qualityView(assessSearchQuality(qualityPresets.compatibility, "Show Complete", 1));
    expect(unknown.status).toBe("needs_inspection");
    expect(unknown.violations).toEqual([]);
    expect(unknown.inspectionReasons).toHaveLength(2);
    expect(qualityView(assessSearchQuality(qualityPresets.compatibility, "Show_1080p_H.264", 1)).status).toBe("compatible");
    expect(qualityView(assessSearchQuality(qualityPresets.compatibility, "Show.1080p.AV1", 1)).status).toBe("incompatible");
    expect(qualityView(assessSearchQuality(qualityPresets.compatibility, "Show.4K.HDR.x265", 1)).status).toBe("incompatible");
  });

  test("inspects each selected video and excludes unselected alternate encodes and extras", () => {
    const manifest = { payloadName: "Show Complete", files: [
      { index: 0, path: "Show.S01E01.1080p.x264.mkv", length: 100 },
      { index: 1, path: "Show.S01E02.1080p.x265.mkv", length: 100 },
      { index: 2, path: "Extras/Trailer.2160p.x265.mkv", length: 100 },
      { index: 3, path: "Show.S01E01.en.srt", length: 10 },
    ] };
    expect(assessManifestQuality(qualityPresets.compatibility, manifest).status).toBe("incompatible");
    const selected = assessManifestQuality(qualityPresets.compatibility, manifest, { selectedFiles: [0, 3] });
    expect(selected.status).toBe("compatible");
    expect(selected.files.map(file => file.index)).toEqual([0]);
    expect(assessManifestQuality(qualityPresets.compatibility, manifest, { selectedFiles: [9] }).status).toBe("needs_inspection");
  });

  test("uses specific file evidence before torrent labels and retains unresolved manifest evidence", () => {
    const manifest = { payloadName: "Show.1080p.x265", files: [{ index: 0, path: "Show.1080p.x265/Show.S01E01.720p.x264.mkv", length: 100 }] };
    const result = assessManifestQuality(qualityPresets.compatibility, manifest);
    expect(result.status).toBe("compatible");
    expect(result.files[0].codec).toBe("h264");
    expect(result.files[0].detectedResolution).toBe(720);
    expect(assessManifestQuality(qualityPresets.compatibility, { payloadName: "Show", files: [{ index: 0, path: "Episode.mkv", length: 100 }] }).status).toBe("needs_inspection");
    expect(assessManifestQuality(qualityPresets.compact, { payloadName: "Show.720p.x265", files: [{ index: 0, path: "Episode.mkv", length: 100 }] }, { totalBytes: 13 * 1024 ** 3 }).status).toBe("incompatible");
  });

  test("bounds tool-facing quality detail for large mixed packs without hiding counts", () => {
    const files = Array.from({ length: 30 }, (_, index) => ({ index, path: `Episode.${index}.1080p.x265.mkv`, length: 100 }));
    const assessment = assessManifestQuality(qualityPresets.compatibility, { payloadName: "Show", files });
    const view = qualityView(assessment);
    expect(view.status).toBe("incompatible");
    expect(view.violations).toHaveLength(12);
    expect(view.violationCount).toBe(30);
    expect(assessment.files).toHaveLength(30);
  });
});
