<script>
  import { onMount } from 'svelte';
  import { acquisitionRequests } from '../acquisition-state';
  let requests = [];
  let error = '';
  let busyIds = new Set();
  const labels = { planning: 'Building the plan', working: 'Filling your library', waiting: 'Waiting and retrying', paused: 'Paused', complete: 'Complete in Plex', cancelled: 'Cancelled', settled: 'Finished with unresolved entries' };

  async function refresh() {
    const response = await fetch('/api/ingest');
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Could not load requests');
    requests = (body.requests || []).filter(request => request.status !== 'cancelled');
    acquisitionRequests.set(requests);
  }
  async function control(id, action) {
    busyIds = new Set(busyIds).add(id);
    error = '';
    try {
      const response = await fetch(`/api/ingest/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Could not update the request');
      await refresh();
    } catch (caught) { error = caught.message || String(caught); }
    finally { const next = new Set(busyIds); next.delete(id); busyIds = next; }
  }
  function researchSources(request) { return [...new Set(request.works.flatMap(work => [...(work.evidence || []), ...(work.guideUrl ? [work.guideUrl] : [])]).concat((request.presentations || []).flatMap(p => p.entries.flatMap(e => e.evidence || []))))].filter(url => /^https?:\/\//.test(url)); }
  function count(request, status) { return request.works.flatMap((work) => work.units).filter((unit) => !status || unit.status === status).length; }
  onMount(() => {
    let stopped = false;
    let timer;
    const poll = async () => {
      try { await refresh(); } catch (caught) { if (!stopped) error = caught.message || String(caught); }
      if (!stopped) timer = setTimeout(poll, 3000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  });
</script>
<section class="mission-console" aria-label="AI acquisition activity">
  {#if error}<p role="alert">{error}</p>{/if}
  {#each requests as request (request.id)}
    <article class="mission" data-state={request.status}>
      <div class="mission-band"><span>AI COMMAND / {request.status === 'paused' ? 'STANDBY' : request.status === 'complete' ? 'MONITORING' : 'OPERATIONS'}</span><b>{labels[request.status]}</b></div>
      <div class="mission-body">
        <h2>{request.prompt}</h2>
        <ol class="mission-stages" aria-label="Acquisition stages">
          <li class:done={!!request.outline || !!request.agent?.manifestSealed}>01 / Interpret request</li>
          <li class:done={request.agent ? request.agent.manifestSealed : request.works.length > 0 && request.works.every(w => w.catalogComplete)}>02 / Build manifest</li>
          <li class:done={request.agent?.status === 'complete' || request.aiResearch?.status === 'complete'}>03 / Find sources</li>
          <li class:done={request.status === 'complete'}>04 / Fill library</li>
        </ol>
        <p class="mission-message" aria-live="polite">{request.message}</p>
        <div class="mission-readouts"><span><b>{request.works.length}</b> TITLES</span><span><b>{count(request)}</b> MANIFEST ENTRIES</span><span><b>{count(request, 'complete')}</b> IN PLEX</span><span><b>{request.agent ? request.agent.calls : `${request.aiResearch?.calls || 0} / 2`}</b> {request.agent ? 'AI TURNS' : 'AI SOURCE REVIEWS'}</span>{#if request.agent}<span><b>{request.agent.toolCalls}</b> TOOL RESULTS</span>{/if}</div>
        {#if request.status === 'waiting'}<p class="small">No action needed. Next source attempt: {new Date(request.nextAttemptAt).toLocaleString()}. Saved progress will be reused.</p>{/if}
        {#if request.agent?.status === 'complete'}<p class="small">Research finished. Downloads and custom presentations continue without AI calls.</p>{/if}
        {#if request.agent?.unresolvedCriteria.length}<ul class="unresolved-criteria">{#each request.agent.unresolvedCriteria as criterion}<li>{criterion}</li>{/each}</ul>{/if}
        {#each request.presentations || [] as presentation}<p class="small"><strong>Additional Plex view: {presentation.title}</strong> · {presentation.message || `${presentation.entries.length} entries planned`}</p>{/each}
        {#if request.aiResearch?.status === 'complete'}<p class="small">AI research saved. Automatic retries make no AI calls.</p>{/if}
        {#if request.agent?.scopeSummary}<p class="small">{request.agent.scopeSummary}</p>{/if}
        {#if researchSources(request).length}<details class="mission-log"><summary>Research sources</summary><ul>{#each researchSources(request) as url}<li><a href={url} target="_blank" rel="noreferrer">{url}</a></li>{/each}</ul></details>{/if}
        {#if request.progress.length}<details class="mission-log"><summary>Activity log</summary><ul>{#each request.progress.slice(-8) as message}<li>{message}</li>{/each}</ul></details>{/if}
        <div class="mission-controls">
          {#if request.agent}
            {#if (request.agent?.status === 'complete' || ['paused','settled','complete'].includes(request.status))}<button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'continue-research')}>Continue AI research</button>
            {:else}<button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'pause')}>Pause filling</button>{/if}
            <button class="danger-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'cancel')}>Cancel acquisition</button>
            <span class="small">{(request.agent?.status === 'complete' || ['paused','settled','complete'].includes(request.status)) ? 'Continue AI research authorizes another AI session. Automatic background checks do not.' : request.agent.status === 'complete' ? 'Background work uses the saved plan without further AI spending.' : 'AI research continues until every released entry is covered or explicitly unresolved. Pausing preserves its progress.'}</span>
          {:else if request.status === 'complete' && request.works.some(w => w.allSeasons)}
            <span class="small">Watching the episode guide daily for new releases.</span>
            <button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'resume')}>Check new episodes</button>
            <button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'cancel')}>Stop watching</button>
          {:else if request.status !== 'complete'}
            {#if request.status === 'paused' && request.aiPlanningAttemptedAt && !request.outline && !request.works.length}
              <button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'retry-planning')}>Retry AI planning (one paid call)</button>
            {:else}
              <button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, request.status === 'paused' ? 'resume' : 'pause')}>{request.status === 'paused' ? 'Resume request' : 'Pause filling'}</button>
            {/if}
            {#if request.status === 'waiting'}<button class="secondary-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'resume')}>Retry now</button>{/if}
            <button class="danger-button" disabled={busyIds.has(request.id)} on:click={() => control(request.id, 'cancel')}>Cancel acquisition</button>
            <span class="small">Pausing stops new searches. Queued transfers continue.</span>
          {/if}
        </div>
      </div>
    </article>
  {/each}
</section>
<style>
.mission-console { display:grid; gap:1rem; }
.mission { margin-top:1rem; border-left:1rem solid var(--violet); border-bottom:5px solid var(--violet); border-radius:1.5rem 0 0 1.5rem; overflow:hidden; background:var(--panel); }
.mission-band { display:flex; justify-content:space-between; gap:1rem; padding:.5rem 1rem; background:var(--violet); color:#000; text-transform:uppercase; font-weight:800; }
.mission-body { padding:1rem 1.3rem; }
h2 { margin:0 0 1rem; color:var(--barley); overflow-wrap:anywhere; }
.mission-stages { display:flex; flex-wrap:wrap; gap:6px; list-style:none; padding:0; }
.mission-stages li { flex:1; min-width:8rem; padding:.5rem .8rem; background:var(--track); color:var(--muted); border-bottom:4px solid var(--violet); }
.mission-stages li.done { color:var(--green); border-color:var(--green); }
.mission-message { color:var(--salmon); font-size:1.1rem; overflow-wrap:anywhere; }
.mission-readouts { display:flex; flex-wrap:wrap; gap:.7rem 2rem; color:var(--muted); font-size:.8rem; }
.mission-readouts b { color:var(--barley); font-size:1.2rem; margin-right:.3rem; }
.mission-log { margin:1rem 0; color:var(--muted); font-size:.85rem; } summary { cursor:pointer; color:var(--violet); } li { margin:.3rem 0; }
.mission-controls { display:flex; flex-wrap:wrap; gap:.7rem; align-items:center; margin-top:1rem; }
.mission-controls .small { flex-basis:100%; }
@media(max-width:600px) { .mission-band { flex-direction:column; gap:.3rem; } .mission-body { padding:1rem; } }
</style>
