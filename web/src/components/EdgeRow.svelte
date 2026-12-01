<script lang="ts">
  // What lies next to a passage: a gap, the start or end of its source, or
  // more of the same segment.
  import type { Edge } from "../lib/view.ts";
  import { edgeText } from "../lib/labels.ts";

  let { edge, where }: { edge: Edge; where: "before" | "after" } = $props();
  const t = $derived(edgeText(edge, where));
</script>

<div class="edge {t.tone} {where}">
  <span class="glyph" aria-hidden="true"></span>
  <span class="text">{t.text}</span>
</div>

<style>
  .edge {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 14px 6px 12px;
    font: 500 12px/1.3 var(--font-mono);
    color: var(--ink-3);
  }
  .glyph {
    flex: none;
    width: 34px;
    height: 10px;
    border-radius: 3px;
  }
  .gap {
    color: var(--amber);
    background: repeating-linear-gradient(135deg, color-mix(in oklab, var(--amber-wash) 90%, transparent) 0 6px, transparent 6px 12px);
  }
  .gap .glyph {
    border: 1px dashed var(--amber);
  }
  .cap .glyph {
    height: 3px;
    background: var(--ink-3);
  }
  .flow .glyph {
    height: 10px;
    background: radial-gradient(circle, var(--ink-3) 1.2px, transparent 1.6px) 0 50% / 7px 7px repeat-x;
  }
  .quiet .glyph {
    height: 2px;
    background: repeating-linear-gradient(90deg, var(--ink-3) 0 3px, transparent 3px 7px);
  }
</style>
