import type { AgentSummary, Presentation } from './acquisition-agent-model';
import type { SearchQualityProfile } from "../search-quality";
import type { SearchWork } from "./torrent-search";
import type { IngestSearchTask } from "./ingest-search-state";
import type { IngestResearch } from "./ingest-research-model";
import { manifestWorkKey } from '../manifest-dismissal';

export type IngestUnit = {
  key: string;
  title: string;
  season?: number;
  episode?: number;
  airdate?: string;
  unresolvedReason?: string;
  evidence?: string[];
  status: "unresolved" | "missing" | "unaired" | "queued" | "downloading" | "verifying" | "complete";
};
export type IngestWork = SearchWork & {
  units: IngestUnit[];
  guideUrl?: string;
  catalogComplete: boolean;
  catalogNote?: string;
  evidence?: string[];
  catalogId?: number;
};
export type IngestSource = {
  queueId: string;
  workId: string;
  sourceUrl: string;
  unitKeys: string[];
  addedAt: string;
};
export type IngestRequest = {
  id: string;
  conversationId?: string;
  adoptedRequestIds?: string[];
  agent?: AgentSummary;
  presentations?: Presentation[];
  supersededBy?: string;
  parentRequestId?: string;
  prompt: string;
  status: "planning" | "working" | "waiting" | "paused" | "complete" | "cancelled" | "settled";
  approvedAt: string;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt: string;
  catalogUpdatedAt?: string;
  qualityProfile: SearchQualityProfile;
  works: IngestWork[];
  dismissedWorks?: Record<string, { unitKeys: string[]; dismissedAt: string }>;
  sources: IngestSource[];
  rejectedSources: Array<{ sourceUrl: string; at: string; reason: string }>;
  searchTasks?: IngestSearchTask[];
  outline?: { works: SearchWork[]; qualityProfile: SearchQualityProfile; unresolvedCriteria: string[] };
  aiPlanningAttemptedAt?: string;
  aiResearch?: IngestResearch;
  progress: string[];
  message: string;
};

export function unitKey(season: number, episode: number) {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

export function catalogKey(work: Pick<IngestWork, "title" | "year" | "type">) {
  return manifestWorkKey(work);
}

export function requestIsComplete(works: IngestWork[]) {
  return works.length > 0 && works.every((work) => work.catalogComplete && work.units.length > 0
    && work.units.every((unit) => unit.status === "complete"));
}
