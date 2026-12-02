import { writable } from 'svelte/store';
import type { IngestRequest } from './server/ingest-model';
import type { AcquisitionTransfer } from './ingest-view';
import type { TransferVisual } from './tactical-visuals';
export const acquisitionRequests = writable<IngestRequest[]>([]);
export const acquisitionTransfers = writable<(AcquisitionTransfer & { shape?: string; visual?: TransferVisual })[]>([]);
