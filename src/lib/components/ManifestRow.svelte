<script>
  import { manifestView, episodeView } from '../ingest-view';
  import { workIsComplete } from '../manifest-dismissal';
  import { episodeVisual, seasonRgb, shapeMask, tacticalWorkKey } from '../tactical-visuals';
  export let request;
  export let work;
  export let units;
  export let transfers;
  export let level = 'show';
  export let season = undefined;
  export let root = false;
  let expanded = false;
  let clearing = false;
  let clearError = '';
  let removalId = '';
  async function removeWork() {
    if (clearing) return;
    if (!window.confirm(`Remove ${work.title} from Downloads? This stops acquiring this title and removes its downloads and partial files. Plex media stays in place. Current AI research for this title may pause; other downloads continue.`)) return;
    clearing = true;
    clearError = '';
    removalId ||= globalThis.crypto?.randomUUID?.() || `remove-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    try {
      const response = await fetch('/api/ingest/remove-work', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: request.id, workId: work.id, operationId: removalId })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not finish removing this entry. Please try again.');
      window.dispatchEvent(new Event('torplex:refresh'));
    } catch (error) {
      clearError = error instanceof Error ? error.message : 'Could not finish removing this entry. Please try again.';
    } finally { clearing = false; }
  }
  async function clearWork() {
    if (clearing) return;
    clearing = true;
    clearError = '';
    try {
      const response = await fetch('/api/ingest/clear-completed', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: request.id, workId: work.id })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not clear this entry. Please try again.');
      window.dispatchEvent(new Event('torplex:refresh'));
    } catch (error) {
      clearError = error instanceof Error ? error.message : 'Could not clear this entry. Please try again.';
    } finally { clearing = false; }
  }
  $: view = manifestView(request, work, units, transfers);
  $: leaf = level === 'episode' || work.type === 'movie';
  $: episode = leaf ? episodeView(request, work, units[0], transfers) : undefined;
  $: status = episode ? ({ unresolved:'failed', complete:'completed', downloading:'active', verifying:'organizing', searching:'searching', queued:'queued', paused:'paused', held:'held' }[episode.status] || 'pending') : view.status;
  $: title = level === 'show' || work.type === 'movie' ? `${work.title}${work.year ? ` (${work.year})` : ''}` : level === 'season' ? `${root ? work.title + ' · ' : ''}Season ${season}` : `${units[0].key} · ${units[0].title}`;
  $: percent = leaf ? episode.percent || 0 : view.percent;
  $: seasons = [...new Set(units.map(unit => unit.season))].sort((a,b) => a-b);
  $: identity = level === 'episode' && work.type === 'show' ? episodeVisual(units[0].season, units[0].episode) : undefined;
  $: markers = view.active.flatMap(transfer => {
    const members = transfer.visual?.members?.filter(member => member.workKey === tacticalWorkKey(work) && units.some(unit => unit.key === member.unitKey)) || [];
    return (members.length ? members : transfer.visual ? [transfer.visual] : []).map(member => ({ ...member, transferId: transfer.id }));
  });
</script>
<div class="manifest-group" data-level={level}>
  <article class="item manifest-row {status}" data-address={level === 'episode' ? units[0].key : level === 'season' ? `S/${season}` : 'LIB'}>
    <div class="title item-title">
      {#if !leaf}
        <button type="button" class="manifest-toggle" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${title}`} aria-expanded={expanded} on:click={() => expanded = !expanded}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
        </button>
      {/if}
      {#if identity}
        <span class="torrent-marker episode-tactical-marker" data-shape={identity.shape} data-season={identity.season} data-episode={identity.episode} style={`--tactical-rgb:${identity.rgb};--tactical-mask:${shapeMask(identity.shape)}`} title={`${identity.label} · tactical marker`} role="img" aria-label={`${identity.label} tactical marker`}></span>
      {:else if level === 'season'}
        <span class="season-color" data-season={season} style={`--tactical-rgb:${seasonRgb(season)}`} title={`Season ${season} tactical color`}></span>
      {/if}
      <div class="title-copy"><span data-role="title" title={title}>{title}</span><span class="mono">{leaf ? units[0].airdate ? `${units[0].status === 'unaired' ? 'Expected' : 'Released'} ${units[0].airdate}` : work.type === 'movie' ? 'MOVIE' : 'EPISODE' : `${units.length} episodes · ${level === 'show' ? `${seasons.length} seasons · ` : ''}${view.linked.length} sources`}</span>
        {#if markers.length}<span class="manifest-markers">{#if !identity}{#each markers.slice(0, 8) as marker}<a href="#tactical" title={`${marker.label}${markers.length > 1 ? ' · shared transfers keep source progress' : ''}`} aria-label={`Tactical map: ${work.title}, ${marker.label}`}><span class="torrent-marker" data-transfer-id={marker.transferId} data-shape={marker.shape} style={`--tactical-rgb:${marker.rgb};--tactical-mask:${shapeMask(marker.shape)}`}></span></a>{/each}{#if markers.length > 8}<small>+{markers.length - 8}</small>{/if}{/if}<a class="tactical-link" href="#tactical" aria-label={`Tactical map: ${title}`}>TACTICAL LINK</a></span>{/if}
      </div>
    </div>
    <div class="item-status"><span class="chip {status}">{episode?.label || view.label}</span></div>
    <div class="item-progress">
      <div data-role="progress-label" title={leaf && episode.status === 'complete' ? 'Plex library entry and an existing compatible media file found' : undefined}>{leaf ? episode.status === 'complete' ? 'Available in Plex' : episode.percent !== undefined ? `${Math.round(percent)}% of source` : episode.status === 'unaired' ? 'Awaiting release' : 'Source pending' : `${view.complete} / ${units.length} in Plex`}</div>
      <div class="item-bar"><div class="item-fill" style:width={`${percent}%`}></div></div>
      <div class="mono" data-role="detail" title={episode?.detail || work.catalogNote || ''}>{leaf ? episode.detail || (episode.rate ? 'Source transfer • shared packs count once' : units[0].airdate && episode.status === 'unaired' ? units[0].airdate : episode.label) : `${view.downloading} downloading · ${view.queued} queued · ${view.waiting} searching${view.paused ? ` · ${view.paused} paused` : ''}${view.held ? ` · ${view.held} on hold` : ''}${view.unresolved ? ` · ${view.unresolved} unresolved` : ''}${view.unaired ? ` · ${view.unaired} unreleased` : ''}${!work.catalogComplete ? ' · guide incomplete' : ''}`}</div>
    </div>
    <div class="item-stat item-rate"><div class="label">Rate</div><div>{leaf ? episode.rate || '—' : view.active.length === 1 ? view.active[0].progress?.rate || 'Connecting' : view.active.length ? `${view.active.length} transfers` : '—'}</div></div>
    <div class="item-stat item-eta"><div class="label">ETA</div><div>{leaf ? episode.eta || '—' : view.active.length === 1 ? view.active[0].progress?.eta || '—' : '—'}</div></div>
    <div class="item-actions">
      {#if !leaf}
        <button type="button" class="manifest-details-toggle" aria-expanded={expanded} on:click={() => expanded = !expanded}>
          <span>{expanded ? 'Collapse' : level === 'show' ? 'Seasons' : 'Episodes'}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
        </button>
      {/if}
      {#if root && !workIsComplete(work)}
        <button type="button" class="secondary-button manifest-clear" disabled={clearing} aria-label={`Remove ${title} from downloads`} title="Stop acquiring this title and remove its downloads and partial files. Plex media stays in place." on:click={removeWork}>{clearing ? 'Removing…' : 'Remove'}</button>
      {/if}
      {#if root && workIsComplete(work)}
        <button type="button" class="secondary-button manifest-clear" disabled={clearing} aria-label={`Clear ${title} from downloads`} title="Remove this finished entry from Downloads. Plex media stays in place." on:click={clearWork}>{clearing ? 'Clearing…' : 'Clear'}</button>
      {/if}
    </div>
  </article>
  {#if clearError}<p class="unresolved-reason" role="alert">{clearError}</p>{/if}
  {#if leaf && units[0].unresolvedReason}<p class="unresolved-reason">{units[0].unresolvedReason}</p>{/if}
  {#if expanded && !leaf}
    <div class="manifest-children">
      {#if level === 'show'}
        {#each seasons as number (number)}<svelte:self {request} {work} {transfers} units={units.filter(unit => unit.season === number)} level="season" season={number} />{/each}
      {:else}
        {#each units as unit (unit.key)}<svelte:self {request} {work} {transfers} units={[unit]} level="episode" />{/each}
      {/if}
    </div>
  {/if}
</div>
