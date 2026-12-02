export type QualityPresetId = "balanced" | "compatibility" | "compact" | "maximum" | "custom";

export type SearchQualityProfile = {
  preset: QualityPresetId;
  preferredResolution: 0 | 720 | 1080 | 2160;
  minimumResolution: 0 | 480 | 720 | 1080 | 2160;
  maximumResolution: 0 | 720 | 1080 | 2160;
  hdrMode: "allow" | "avoid" | "prefer";
  codec: "any" | "h264" | "h265";
  directPlay: boolean;
  maxSourceGiB: number;
};

export const qualityPresets: Record<Exclude<QualityPresetId, "custom">, SearchQualityProfile> = {
  balanced: {
    preset: "balanced",
    preferredResolution: 1080,
    minimumResolution: 720,
    maximumResolution: 2160,
    hdrMode: "allow",
    codec: "any",
    directPlay: false,
    maxSourceGiB: 0,
  },
  compatibility: {
    preset: "compatibility",
    preferredResolution: 1080,
    minimumResolution: 480,
    maximumResolution: 1080,
    hdrMode: "avoid",
    codec: "h264",
    directPlay: true,
    maxSourceGiB: 0,
  },
  compact: {
    preset: "compact",
    preferredResolution: 720,
    minimumResolution: 480,
    maximumResolution: 1080,
    hdrMode: "allow",
    codec: "h265",
    directPlay: false,
    maxSourceGiB: 12,
  },
  maximum: {
    preset: "maximum",
    preferredResolution: 2160,
    minimumResolution: 1080,
    maximumResolution: 2160,
    hdrMode: "prefer",
    codec: "any",
    directPlay: false,
    maxSourceGiB: 0,
  },
};

const resolutions = new Set([0, 480, 720, 1080, 2160]);

function resolution(value: unknown, fallback: number) {
  const parsed = Number(value);
  return resolutions.has(parsed) ? parsed as 0 | 480 | 720 | 1080 | 2160 : fallback;
}

export function normalizeQualityProfile(value: unknown): SearchQualityProfile {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const requestedPreset = String(input.preset || "compatibility") as QualityPresetId;
  const preset = requestedPreset in qualityPresets ? requestedPreset as Exclude<QualityPresetId, "custom"> : "balanced";
  const base = qualityPresets[preset];
  const minimumResolution = resolution(input.minimumResolution, base.minimumResolution) as SearchQualityProfile["minimumResolution"];
  const maximumResolution = resolution(input.maximumResolution, base.maximumResolution) as SearchQualityProfile["maximumResolution"];
  const preferredResolution = resolution(input.preferredResolution, base.preferredResolution) as SearchQualityProfile["preferredResolution"];
  const hdrMode = ["allow", "avoid", "prefer"].includes(String(input.hdrMode))
    ? String(input.hdrMode) as SearchQualityProfile["hdrMode"]
    : base.hdrMode;
  const codec = ["any", "h264", "h265"].includes(String(input.codec))
    ? String(input.codec) as SearchQualityProfile["codec"]
    : base.codec;
  const directPlay = typeof input.directPlay === "boolean" ? input.directPlay : base.directPlay;
  const requestedMax = Number(input.maxSourceGiB);
  const maxSourceGiB = Number.isFinite(requestedMax) ? Math.min(1000, Math.max(0, requestedMax)) : base.maxSourceGiB;
  const boundedMinimum = maximumResolution && minimumResolution > maximumResolution
    ? maximumResolution as SearchQualityProfile["minimumResolution"]
    : minimumResolution;
  const customized = preferredResolution !== base.preferredResolution
    || boundedMinimum !== base.minimumResolution
    || maximumResolution !== base.maximumResolution
    || hdrMode !== base.hdrMode
    || codec !== base.codec
    || directPlay !== base.directPlay
    || maxSourceGiB !== base.maxSourceGiB;
  return {
    preset: customized || requestedPreset === "custom" ? "custom" : preset,
    preferredResolution,
    minimumResolution: boundedMinimum,
    maximumResolution,
    hdrMode,
    codec,
    directPlay,
    maxSourceGiB,
  };
}

export function qualitySearchTerms(profile: SearchQualityProfile) {
  const terms: string[] = [];
  if (profile.preferredResolution) terms.push(`${profile.preferredResolution}p`);
  if (profile.codec === "h264") terms.push("x264");
  if (profile.codec === "h265") terms.push("x265");
  if (profile.hdrMode === "prefer") terms.push("HDR");
  return terms.join(" ");
}

export function assessSearchQuality(
  profile: SearchQualityProfile,
  name: string,
  totalBytes: number,
) {
  return assessDetectedQuality(profile, detectQuality(name), totalBytes);
}

export type QualityCompatibility = "compatible" | "incompatible" | "needs_inspection";

function detectQuality(name: string) {
  const normalized = name.replaceAll("_", " ");
  const detectedResolution = Number(normalized.match(/\b(4320|2160|1080|720|576|480)[pi]\b/i)?.[1]
    || (/\b(?:4k|uhd)\b/i.test(normalized) ? 2160 : 0));
  const codec = /\b(?:x265|h[ .-]?265|hevc)\b/i.test(normalized) ? "h265"
    : /\b(?:x264|h[ .-]?264|avc)\b/i.test(normalized) ? "h264"
      : normalized.match(/\b(?:av1|vp9|xvid|divx|mpeg[ .-]?2)\b/i)?.[0].toLowerCase() || "unknown";
  return {
    detectedResolution, codec,
    hdr: /\b(?:hdr(?:10\+?)?|dolby[ ._-]*vision|dovi|dv)\b/i.test(normalized),
    tenBit: /\b(?:10[ ._-]*bit|hi10p|main[ ._-]*10)\b/i.test(normalized),
  };
}

function assessDetectedQuality(profile: SearchQualityProfile, detected: ReturnType<typeof detectQuality>, totalBytes: number) {
  const { detectedResolution, codec, hdr, tenBit } = detected;
  const violations: string[] = [];
  const inspectionReasons: string[] = [];
  if (detectedResolution && profile.minimumResolution && detectedResolution < profile.minimumResolution) {
    violations.push(`${detectedResolution}p is below the ${profile.minimumResolution}p minimum`);
  }
  if (detectedResolution && profile.maximumResolution && detectedResolution > profile.maximumResolution) {
    violations.push(`${detectedResolution}p exceeds the ${profile.maximumResolution}p maximum`);
  }
  if (profile.hdrMode === "avoid" && hdr) violations.push("HDR is disabled by the profile");
  if (profile.codec !== "any" && codec !== "unknown" && codec !== profile.codec) {
    violations.push(`${codec.toUpperCase()} does not match the ${profile.codec.toUpperCase()} codec requirement`);
  }
  if (profile.codec !== "any" && codec === "unknown") {
    inspectionReasons.push(`${profile.codec.toUpperCase()} could not be verified from the release or manifest name`);
  }
  if (!detectedResolution && (profile.minimumResolution || profile.maximumResolution)) {
    inspectionReasons.push("Resolution could not be verified from the release or manifest name");
  }
  if (profile.directPlay && tenBit) violations.push("10-bit video is outside the universal direct-play profile");
  if (profile.maxSourceGiB > 0 && totalBytes > profile.maxSourceGiB * 1024 ** 3) {
    violations.push(`source exceeds ${profile.maxSourceGiB} GiB`);
  }
  if (profile.maxSourceGiB > 0 && !(totalBytes > 0)) inspectionReasons.push("Source size could not be verified");
  let score = 0;
  if (detectedResolution && profile.preferredResolution) {
    const distance = Math.abs(Math.log2(detectedResolution / profile.preferredResolution));
    score += Math.max(-22, 24 - distance * 18);
  }
  if (profile.codec !== "any" && codec !== "unknown") score += codec === profile.codec ? 14 : -9;
  if (profile.hdrMode === "prefer") score += hdr ? 14 : 0;
  const status: QualityCompatibility = violations.length ? "incompatible" : inspectionReasons.length ? "needs_inspection" : "compatible";
  return { status, allowed: status === "compatible", violations, inspectionReasons, score, detectedResolution, hdr, codec, tenBit };
}

export type SearchQualityAssessment = ReturnType<typeof assessSearchQuality>;

/** A compact, explicit tool result: unknown evidence is not a confirmed conflict. */
export function qualityView(assessment: Pick<SearchQualityAssessment, "status" | "allowed" | "violations" | "inspectionReasons">) {
  return {
    status: assessment.status, allowed: assessment.allowed,
    violations: assessment.violations.slice(0, 12), inspectionReasons: assessment.inspectionReasons.slice(0, 12),
    violationCount: assessment.violations.length, inspectionReasonCount: assessment.inspectionReasons.length,
  };
}

export function searchQualityIsUsable(assessment: SearchQualityAssessment) {
  return assessment.status !== "incompatible";
}

export type QualityManifestFile = { index: number; path: string; length: number };

/** Assess every selected video independently; one good file cannot hide a mixed-codec pack. */
export function assessManifestQuality(
  profile: SearchQualityProfile,
  manifest: { payloadName: string; files: readonly QualityManifestFile[] },
  options: { selectedFiles?: readonly number[]; sourceName?: string; totalBytes?: number } = {},
) {
  const selected = options.selectedFiles ? new Set(options.selectedFiles) : undefined;
  const files = manifest.files.filter(file => (!selected || selected.has(file.index)) && file.length > 0
    && /\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i.test(file.path)
    && !/(?:^|[\/ ._-])(?:sample|trailer|featurette|extras?|proof)(?:[\/ ._-]|$)/i.test(file.path));
  const payload = detectQuality(manifest.payloadName);
  const listing = detectQuality(options.sourceName || "");
  const fallback = {
    ...payload,
    detectedResolution: payload.detectedResolution || listing.detectedResolution,
    codec: payload.codec !== "unknown" ? payload.codec : listing.codec,
    hdr: payload.hdr || listing.hdr, tenBit: payload.tenBit || listing.tenBit,
  };
  const assessments = files.map(file => {
    const filename = file.path.split(/[\\/]/).at(-1) || file.path;
    const detected = detectQuality(filename);
    const directory = detectQuality(file.path.slice(0, -filename.length));
    const assessment = assessDetectedQuality({ ...profile, maxSourceGiB: 0 }, {
      detectedResolution: detected.detectedResolution || directory.detectedResolution || fallback.detectedResolution,
      codec: detected.codec !== "unknown" ? detected.codec : directory.codec !== "unknown" ? directory.codec : fallback.codec,
      hdr: /\bSDR\b/i.test(filename) ? false : detected.hdr || directory.hdr || fallback.hdr,
      tenBit: /\b8[ ._-]*bit\b/i.test(filename) ? false : detected.tenBit || directory.tenBit || fallback.tenBit,
    }, file.length);
    return { index: file.index, path: file.path, ...assessment };
  });
  const violations = [...new Set(assessments.flatMap(file => file.violations.map(reason => `${file.path}: ${reason}`)))];
  const inspectionReasons = [...new Set(assessments.flatMap(file => file.inspectionReasons.map(reason => `${file.path}: ${reason}`)))];
  if (!files.length) inspectionReasons.push("No selected video files were available for quality inspection");
  if (selected && [...selected].some(index => !manifest.files.some(file => file.index === index))) {
    inspectionReasons.push("Some selected file indices are absent from the inspected manifest");
  }
  const totalBytes = options.totalBytes ?? files.reduce((total, file) => total + file.length, 0);
  if (profile.maxSourceGiB > 0 && totalBytes > profile.maxSourceGiB * 1024 ** 3) violations.push(`source exceeds ${profile.maxSourceGiB} GiB`);
  const status: QualityCompatibility = violations.length ? "incompatible" : inspectionReasons.length ? "needs_inspection" : "compatible";
  return { status, allowed: status === "compatible", violations, inspectionReasons, totalBytes, files: assessments };
}

export type PlexMediaDescriptor = {
  videoCodec?: string;
  videoResolution?: string;
  height?: number;
  container?: string;
  videoProfile?: string;
  audioCodec?: string;
  file?: string;
};

export function assessPlexMediaQuality(profile: SearchQualityProfile, media: PlexMediaDescriptor) {
  const videoCodec = String(media.videoCodec || "").toLowerCase();
  const codec = videoCodec === "hevc" || videoCodec === "h265"
    ? "h265"
    : videoCodec === "h264" || videoCodec === "avc"
      ? "h264"
      : videoCodec || "unknown";
  const resolutionName = String(media.videoResolution || "").toLowerCase();
  const resolution = resolutionName === "4k" ? 2160 : resolutionName === "sd" ? 480
    : Number.parseInt(String(media.videoResolution || media.height || "0"), 10) || 0;
  const descriptor = `${media.file || ""} ${media.videoProfile || ""}`;
  return { ...assessDetectedQuality({ ...profile, maxSourceGiB: 0 }, {
    ...detectQuality(descriptor), codec, detectedResolution: resolution,
  }, 0), resolution };
}
