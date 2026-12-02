<script lang="ts">
  import { formatMessage, type InlinePart } from '../conversation-format';
  export let content: string;
  $: blocks = formatMessage(content);
</script>

{#snippet inline(parts: InlinePart[])}
  {#each parts as part}{#if part.kind === 'link'}<a href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>{:else if part.kind === 'bold'}<strong>{part.text}</strong>{:else if part.kind === 'code'}<code>{part.text}</code>{:else}{part.text}{/if}{/each}
{/snippet}
<div class="conversation-formatted">
  {#each blocks as block}
    {#if block.kind === 'paragraph'}<p>{@render inline(block.parts)}</p>
    {:else if block.ordered}<ol start={block.start}>{#each block.items as item}<li>{@render inline(item)}</li>{/each}</ol>
    {:else}<ul>{#each block.items as item}<li>{@render inline(item)}</li>{/each}</ul>{/if}
  {/each}
</div>
