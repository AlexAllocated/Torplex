<script>
  export let unit;
  export let view;
  export let movie = false;
</script>
<li class="episode-row" data-status={view.status}>
  <div class="episode-name"><strong>{movie ? unit.title : unit.key}</strong>{#if !movie}<span>{unit.title}</span>{/if}</div>
  <div class="episode-state"><span class="status-pill">{view.label}</span>
    {#if view.status === 'downloading'}
      <progress max="100" value={view.percent || 0} aria-label={`${unit.key} source download progress`}></progress>
      <span class="small">{Math.round(view.percent || 0)}% of source · {view.rate || 'Connecting'}{view.eta ? ` · ${view.eta} remaining` : ''}</span>
    {/if}
  </div>
</li>
<style>
.episode-row { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: .8rem 0; border-bottom: 1px solid #ffffff22; }
.episode-name { display: grid; gap: .25rem; min-width: 0; overflow-wrap: anywhere; }
.episode-state { display: grid; gap: .4rem; justify-items: end; text-align: right; }
progress { width: 100%; min-width: 7rem; accent-color: currentColor; }
@media(max-width:600px) { .episode-row { align-items: flex-start; flex-direction: column; } .episode-state { justify-items: start; text-align: left; width: 100%; } }
</style>
