import type { LibraryInventoryItem } from "./library-inventory";
import { catalogKey, type IngestRequest } from "./ingest-model";

type QueueItem = { id: string; ingest?: { requestId: string; workId: string; catalogKey?: string; unitKeys: string[] }; sourceUrl?: string };
export function reconcileIngest(request: IngestRequest, inventory: LibraryInventoryItem[], queue: QueueItem[], states: Record<string, { status?: string }>, today = new Date().toISOString().slice(0, 10)) {
  for (const item of queue) {
    if (item.ingest?.requestId !== request.id || request.sources.some((source) => source.queueId === item.id)) continue;
    // Recover an enqueue that completed immediately before a process restart.
    request.sources.push({ queueId: item.id, workId: item.ingest.workId, unitKeys: item.ingest.unitKeys,
      sourceUrl: item.sourceUrl || "", addedAt: request.updatedAt });
  }
  const normalize = (title: string) => title.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  for (const work of request.works) {
    for (const item of queue) {
      if (!item.ingest || item.ingest.catalogKey !== catalogKey(work) || states[item.id]?.status === "failed"
        || request.sources.some((source) => source.queueId === item.id)) continue;
      const unitKeys = item.ingest.unitKeys.filter((key) => work.units.some((unit) => unit.key === key));
      if (unitKeys.length) request.sources.push({ queueId: item.id, workId: work.id, sourceUrl: item.sourceUrl || "", unitKeys, addedAt: request.updatedAt });
    }
    const owned = inventory.filter((item) => item.source === "plex" && item.type === work.type
      && normalize(item.title) === normalize(work.title) && (work.year === null || item.year === work.year));
    for (const unit of work.units) {
      const complete = work.type === "movie" ? owned.some((item) => item.compatible === true)
        : owned.some((item) => item.episodes?.some((episode) => episode.season === unit.season
          && episode.episode === unit.episode && episode.compatible && Boolean(episode.path)));
      if (complete) { unit.status = "complete"; delete unit.unresolvedReason; continue; }
      const unresolved = unit.unresolvedReason;
      unit.status = unit.airdate !== undefined && (!unit.airdate || (request.agent ? Date.parse(unit.airdate) > Date.now() : unit.airdate >= today)) ? "unaired" : "missing";
      if (unit.status === "unaired") continue;
      if (unresolved) unit.status = "unresolved";
      const sources = request.sources.filter((source) => source.workId === work.id && source.unitKeys.includes(unit.key)
        && queue.some((item) => item.id === source.queueId));
      for (const source of sources) {
        const status = states[source.queueId]?.status || "pending";
        if (status === "failed") continue;
        unit.status = status === "completed" || status === "organizing" ? "verifying"
          : status === "active" ? "downloading" : "queued";
        break;
      }
    }
  }
  return request;
}
