<script lang="ts">
  // One cited line, as text. Matched words, the timestamp and redaction
  // markers are styled spans; nothing is rendered as HTML.
  import { segments } from "../lib/segments.ts";

  let { text, terms = [], log = false }: { text: string; terms?: string[]; log?: boolean } = $props();
  const parts = $derived(segments(text, terms, log));
</script>

{#each parts as part, i (i)}{#if part.kind === "match"}<mark>{part.text}</mark>{:else if part.kind === "marker"}<span class="marker" title="A redaction marker. The producer's rules write this form; a job can also print it.">{part.text}</span>{:else if part.kind === "control"}<span class="ctl" title="An invisible character that changes how text reads, shown here instead of applied">U+{(part.text.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}</span>{:else if part.kind === "time"}<span class="time">{part.text}</span>{:else}{part.text}{/if}{/each}

<style>
  mark {
    background: color-mix(in oklab, var(--green) 22%, transparent);
    color: inherit;
    border-radius: 3px;
    padding: 0 1px;
    box-shadow: inset 0 -1.5px 0 color-mix(in oklab, var(--green) 70%, transparent);
  }
  :global(.side-failed) mark {
    background: color-mix(in oklab, var(--coral) 18%, transparent);
    box-shadow: inset 0 -1.5px 0 color-mix(in oklab, var(--coral) 70%, transparent);
  }
  .marker {
    font-size: 0.86em;
    padding: 0 5px;
    border-radius: 4px;
    border: 1px dashed color-mix(in oklab, var(--amber) 70%, transparent);
    color: var(--amber);
    background: color-mix(in oklab, var(--amber-wash) 70%, transparent);
  }
  .ctl {
    font-size: 0.8em;
    padding: 0 4px;
    border-radius: 4px;
    border: 1px solid var(--rule);
    color: var(--ink-3);
  }
  .time {
    color: var(--ink-3);
  }
</style>
