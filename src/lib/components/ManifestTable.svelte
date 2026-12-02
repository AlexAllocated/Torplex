<script>
  import { onMount } from 'svelte';
  import { acquisitionRequests, acquisitionTransfers } from '../acquisition-state';
  import { isWorkDismissed } from '../manifest-dismissal';
  import ManifestRow from './ManifestRow.svelte';
  let loadError = '';

  onMount(() => {
    let stopped = false;
    let timer;
    let controller;
    let generation = 0;
    async function refresh() {
      clearTimeout(timer);
      controller?.abort();
      const current = ++generation;
      controller = new AbortController();
      try {
        const response = await fetch('/api/ingest', { cache: 'no-store', signal: controller.signal });
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.requests)) throw new Error('Download progress could not be refreshed. Reconnecting…');
        if (!stopped && current === generation) { acquisitionRequests.set(body.requests.filter(request => !request.supersededBy && request.status !== 'cancelled')); loadError = ''; }
      } catch (error) {
        if (!stopped && current === generation) loadError = error instanceof Error ? error.message : 'Download progress could not be refreshed. Reconnecting…';
      } finally { if (!stopped && current === generation) timer = setTimeout(refresh, 3000); }
    }
    void refresh();
    const onRefresh = () => { void refresh(); };
    window.addEventListener('torplex:refresh', onRefresh);
    return () => { stopped = true; clearTimeout(timer); controller?.abort(); window.removeEventListener('torplex:refresh', onRefresh); };
  });
</script>
{#if loadError}<p class="manifest-refresh-error" role="status">{loadError}</p>{/if}
<div class="manifest-table items" aria-label="Library download manifest">
  {#each $acquisitionRequests.filter(request => request.status !== 'cancelled') as request (request.id)}
    {#each request.works.filter(work => work.units.length && !isWorkDismissed(request, work)) as work (work.id)}
      <ManifestRow {request} {work} units={work.units} transfers={$acquisitionTransfers} root level={work.type === 'show' && !work.allSeasons && work.requiredSeasons.length === 1 ? 'season' : 'show'} season={work.requiredSeasons?.[0]} />
    {/each}
  {/each}
</div>
