import type { SearchCandidate } from './torrent-search';
import type { IngestFile } from './ingest-files';
import type { IngestWork } from './ingest-model';

export type AgentSummary = {
  status: 'pending' | 'running' | 'paused' | 'complete';
  calls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  manifestSealed: boolean;
  scopeSummary?: string;
  unresolvedCriteria: string[];
  activity?: string;
  finishedAt?: string;
};
export type PresentationEntry = {
  workId: string; unitKey: string; season: number; episode: number; title: string;
  summary?: string; evidence: string[];
};
export type Presentation = {
  id: string; title: string; summary: string;
  seasons: Array<{ number: number; title: string }>;
  entries: PresentationEntry[];
  status: 'pending' | 'applying' | 'complete' | 'blocked';
  message?: string;
};
export type AgentJournal = {
  version: 1;
  consumedMessageIds?: string[];
  /** Durable intent to return interrupted, unhandled input to the conversation inbox. */
  releasedMessageIds?: string[];
  turnId?: string;
  turnCalls?: number;
  turnStartedAt?: string;
  runStatus?: AgentSummary['status'];
  history: any[];
  inFlight?: boolean;
  /** Native Codex owns its conversation; the Torplex journal remains the media ledger. */
  codex?: {
    threadId: string;
    activeTurnId?: string;
    pendingMessageIds?: string[];
    inputTokens?: number;
    outputTokens?: number;
  };
  calls: Record<string, { name: string; arguments: string; turnId?: string; result?: unknown }>;
  candidates: Record<string, SearchCandidate>;
  probes?: Record<string, import('./acquisition-source-probe').ProbeResult>;
  inspections: Record<string, { payloadName: string; files: IngestFile[]; error?: string }>;
  catalogs: Record<string, IngestWork>;
  searches: Array<{ workId: string; query: string; count: number; error?: string }>;
  evidence: string[];
};
export const newAgentSummary = (): AgentSummary => ({ status:'pending', calls:0, toolCalls:0, inputTokens:0, outputTokens:0, manifestSealed:false, unresolvedCriteria:[] });
export const newAgentJournal = (): AgentJournal => ({version:1,history:[],calls:{},candidates:{},inspections:{},catalogs:{},searches:[],evidence:[]});
