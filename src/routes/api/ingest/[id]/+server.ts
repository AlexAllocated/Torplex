import { json } from "@sveltejs/kit";
import { getSession } from "#lib/server/auth";
import { pauseIngestRequest, resumeIngestRequest, retryIngestPlanning, cancelIngestRequest } from "#lib/server/ingest-worker";
import { ActiveAcquisitionError } from "#lib/server/ingest-store";

export async function POST({ cookies, request, params }) {
  if (!getSession(cookies)) return json({ error: "Unlock Torplex to manage requests" }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  if (!["pause", "resume", "retry-planning", "continue-research", "cancel"].includes(body?.action)) return json({ error: "Choose pause, resume, or retry-planning" }, { status: 400 });
  try {
    const result = body.action === "cancel" ? await cancelIngestRequest(params.id) : body.action === "pause" ? await pauseIngestRequest(params.id) : (body.action === "retry-planning" || body.action === "continue-research") ? await retryIngestPlanning(params.id) : await resumeIngestRequest(params.id);
    return json({ request: result });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, { status: error instanceof ActiveAcquisitionError ? 409 : 400 });
  }
}
