import { json } from "@sveltejs/kit";
import { clearCompletedItems } from "#lib/server/batch";
import { getSession } from "#lib/server/auth";
import { clearCompletedIngestWorks } from "#lib/server/ingest-store";

export async function POST({ cookies }) {
  if (!getSession(cookies)) return json({ error: "Unlock Torplex to manage torrents" }, { status: 401 });
  try {
    const manifest = await clearCompletedIngestWorks();
    const transfers = await clearCompletedItems();
    return json({ ...transfers, clearedWorks: manifest.cleared }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}
