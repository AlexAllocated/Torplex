import { json } from '@sveltejs/kit';
import { getSession } from '#lib/server/auth';
import { clearCompletedIngestWorks } from '#lib/server/ingest-store';

export async function POST({ cookies, request }) {
  if (!getSession(cookies)) return json({ error: 'Unlock Torplex to manage downloads' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const target = body && typeof body.requestId === 'string' && body.requestId.trim()
    && typeof body.workId === 'string' && body.workId.trim()
    ? { requestId: body.requestId, workId: body.workId } : undefined;
  const bulk = body?.all === true && body.requestId === undefined && body.workId === undefined;
  if ((!target && !bulk) || (target && body.all !== undefined)) {
    return json({ error: 'Choose a request and work to clear, or send all: true' }, { status: 400 });
  }
  try {
    return json(await clearCompletedIngestWorks(target), { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}
