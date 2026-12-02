import { json } from "@sveltejs/kit";
import { getSession } from "#lib/server/auth";
import { ActiveAcquisitionError, createIngestRequest, listIngestRequests } from "#lib/server/ingest-store";
import { startIngestWorker } from "#lib/server/ingest-worker";
import { buildStreamStatus } from "#lib/server/batch";

export async function GET({ cookies, url }) {
  if (!getSession(cookies)) return json({ error: "Unlock Torplex to view requests" }, { status: 401 });
  return json({ requests: (await listIngestRequests()).filter(request => !request.supersededBy), ...(url.searchParams.has("transfers") ? { transfers: (await buildStreamStatus()).items } : {}) }, { headers: { "cache-control": "no-store" } });
}
export async function POST({ cookies, request }) {
  if (!getSession(cookies)) return json({ error: "Unlock Torplex to start a request" }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  if (body?.approved !== true) return json({ error: "Approve automatic downloads for this request first" }, { status: 400 });
  try {
    const result = await createIngestRequest(typeof body.prompt === "string" ? body.prompt : "");
    startIngestWorker();
    return json({ request: result }, { status: 202 });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, { status: error instanceof ActiveAcquisitionError ? 409 : 400 });
  }
}
