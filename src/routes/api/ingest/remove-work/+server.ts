import { json } from '@sveltejs/kit';
import { dashboardAccess } from '#lib/server/auth';
import { listIngestRequests } from '#lib/server/ingest-store';
import { loadConversation, stopConversation } from '#lib/server/conversation-store';
import { pauseIngestRequest, waitForIngestRequestIdle, holdIngestRequestManagement } from '#lib/server/ingest-worker';
import { loadAgentJournal } from '#lib/server/acquisition-journal';
import { catalogKey } from '#lib/server/ingest-model';
import { forgetWork, removeManagedDownload, purgeWorkProbes } from '#lib/server/torplex-management';

/** Removing a Downloads entry withdraws acquisition scope; imported library files remain intact. */
export async function POST({ cookies, request }) {
  const access = dashboardAccess(cookies);
  if (!access.ok) return json({ error: access.error }, { status: access.status });
  const body = await request.json().catch(() => null);
  if (!body || Object.keys(body).some(key => !['requestId', 'workId', 'operationId'].includes(key))
    || typeof body.requestId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,199}$/i.test(body.requestId)
    || typeof body.workId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,199}$/i.test(body.workId)
    || typeof body.operationId !== 'string' || !/^[a-z0-9_-]{16,100}$/i.test(body.operationId)) {
    return json({ error: 'Choose an exact request and title, with a unique removal identifier' }, { status: 400 });
  }
  const signal = AbortSignal.timeout(180_000);
  const reason = 'User removed this title from Downloads; preserve imported Plex media.';
  const prefix = `ui-remove-work:${body.operationId}`;
  let aiPaused = false;
  let releaseHold: (() => void) | undefined;
  try {
    const requests = await listIngestRequests();
    let target = requests.find(entry => entry.id === body.requestId);
    if (!target) return json({ error: 'Request not found' }, { status: 404 });
    const work = target.works.find(entry => entry.id === body.workId);
    // Missing work can be a retry after durable withdrawal succeeded but cleanup
    // was interrupted. forgetWork only accepts that with the original call ID.
    if (work) {
      const identity = catalogKey(work);
      const related = requests.filter(entry => !entry.supersededBy && entry.status !== 'cancelled'
        && entry.works.some(candidate => catalogKey(candidate) === identity));
      releaseHold = holdIngestRequestManagement(related.map(entry => entry.id));
      const conversation = await loadConversation();
      const activeRelated = related.filter(entry => ['pending', 'running'].includes(entry.agent?.status || '')
        || !entry.agent && ['planning', 'working', 'waiting'].includes(entry.status));
      if (activeRelated.some(entry => entry.id === conversation.requestId)) {
        await stopConversation();
        aiPaused = true;
      }
      for (const entry of activeRelated) await pauseIngestRequest(entry.id);
      for (const entry of related) {
        await waitForIngestRequestIdle(entry.id, signal);
        if (!entry.agent) continue;
        const journal = await loadAgentJournal(entry.id);
        if (journal.inFlight || journal.runStatus === 'running' || journal.codex?.activeTurnId) {
          throw new Error('AI work is still stopping. No removal was performed; please try again shortly.');
        }
      }
      target = (await listIngestRequests()).find(entry => entry.id === body.requestId)!;
    }
    const context = { request: target, signal, toolCallId: `${prefix}:forget` };
    const plan = await forgetWork({ requestId: body.requestId, workId: body.workId, reason }, context);
    const removed = [];
    const cleanupErrors: string[] = [];
    for (const queueId of plan.queueIds) {
      try {
        const result = await removeManagedDownload({ queueId, reason }, { ...context, toolCallId: `${prefix}:download:${queueId}` });
        if (result.remainingData) cleanupErrors.push(`${queueId}: ${('note' in result && result.note) || 'Some download data could not be removed'}`);
        else removed.push(queueId);
      } catch (error) { cleanupErrors.push(`${queueId}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    let probes;
    try { probes = await purgeWorkProbes({ requestId: body.requestId, workId: body.workId, reason }, { ...context, toolCallId: `${prefix}:probes` }); }
    catch (error) { cleanupErrors.push(error instanceof Error ? error.message : String(error)); }
    if (cleanupErrors.length) return json({ error: `The title is no longer being acquired, but cleanup needs another attempt: ${cleanupErrors.join('; ')}`, withdrawn: true, removed, aiPaused, plexMediaPreserved: true }, { status: 409 });
    return json({ removed: true, removedDownloads: removed.length, probes, aiPaused, plexMediaPreserved: true }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error), aiPaused }, { status: 409 });
  } finally { releaseHold?.(); }
}
