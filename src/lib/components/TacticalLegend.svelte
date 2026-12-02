<script>
  import { acquisitionTransfers } from '../acquisition-state';
  $: active = $acquisitionTransfers.filter(transfer => transfer.status === 'active');
  $: groups = [...new Map(active.flatMap(transfer => transfer.visual?.members || [])
    .filter(member => member.season !== undefined)
    .map(member => [`${member.workKey}:${member.season}`, member])).values()]
    .sort((a, b) => a.workTitle.localeCompare(b.workTitle) || a.season - b.season);
  $: multipleShows = new Set(groups.map(member => member.workKey)).size > 1;
  $: packs = active.some(transfer => transfer.visual?.isPack);
</script>

{#if groups.length}
  <div class="tactical-legend" aria-label="Tactical season color key">
    <div class="tactical-legend-heading"><strong>Color = season <span>·</span> Shape = episode</strong>{#if packs}<span>Packs cycle through included episodes</span>{/if}</div>
    <div class="tactical-legend-seasons">
      {#each groups as member (`${member.workKey}:${member.season}`)}
        <span class="tactical-season-key" title={member.workTitle}>
          <span class="season-color" data-season={member.season} style={`--tactical-rgb:${member.rgb}`}></span>
          <span>{multipleShows ? member.workTitle + ' · ' : ''}Season {member.season}</span>
        </span>
      {/each}
    </div>
  </div>
{/if}
