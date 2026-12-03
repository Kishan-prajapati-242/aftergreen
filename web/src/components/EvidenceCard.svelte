<script lang="ts">
  // One ranked card: where its text comes from, its original lines or entry,
  // what lies next to it, and what it cannot show.
  import type { Card, Kept } from "../lib/view.ts";
  import { sideLabel, sourceLabel } from "../lib/labels.ts";
  import LineText from "./LineText.svelte";
  import EdgeRow from "./EdgeRow.svelte";

  // common: a v1 view's card that shares only function words with the
  // question (lib/matching.ts).
  let { card, max, active = false, common = false }: { card: Card; max: number; active?: boolean; common?: boolean } = $props();

  const share = $derived(Math.max(0.05, card.score / max));
  const log = $derived(card.input !== "source_context");
  const span = $derived(card.span.start === card.span.end ? `line ${card.span.start}` : `lines ${card.span.start}–${card.span.end}`);
  const cov = $derived(card.coverage);

  function value(k: Kept | undefined): { text: string; withheld: boolean } | null {
    if (!k) return null;
    return "text" in k ? { text: k.text, withheld: false } : { text: `withheld (${k.withheld.replace("_", " ")})`, withheld: true };
  }
  const rows = $derived.by(() => {
    const e = card.entry;
    if (!e) return [];
    const out: { label: string; v: { text: string; withheld: boolean } | null }[] = [];
    if (card.source === "manifest") {
      out.push({ label: "section", v: e.section ? { text: e.section, withheld: false } : null });
      out.push({ label: "name", v: value(e.name) });
      out.push({ label: "change", v: { text: e.change, withheld: false } });
      out.push({ label: "value", v: value(e.value) });
    } else {
      out.push({ label: "path", v: value(e.path) });
      out.push({ label: "change", v: { text: e.change + (e.fields?.length ? ` · ${e.fields.join(", ")}` : ""), withheld: false } });
      out.push({ label: "version", v: value(e.version) });
      out.push({ label: "resolved", v: value(e.resolved) });
      out.push({ label: "integrity", v: value(e.integrity) });
      if (e.link !== undefined) out.push({ label: "link", v: { text: String(e.link), withheld: false } });
    }
    return out.filter((r) => r.v !== null);
  });
</script>

<article class="card side-{card.side}" class:active id="card-{card.rank}" tabindex="-1" style:--share={share} aria-label="Rank {card.rank}: {sideLabel(card.side)} {sourceLabel(card)}, {span}">
  <header>
    <span class="rank" aria-hidden="true">{card.rank}</span>
    <div class="what">
      <div class="where"><span class="side-dot"></span><strong>{sideLabel(card.side)}</strong><span class="sep">·</span>{sourceLabel(card)}</div>
      <div class="span">{span}{#if card.path}<span class="sep">·</span><code><LineText text={card.path} /></code>{/if}</div>
    </div>
    <div class="score" title="BM25 retrieval relevance to the question's words, with the bar drawn relative to rank 1. It is not a probability, a diagnosis or a cause.">
      <span class="label">relevance</span>
      <span class="value">{card.score.toFixed(3)}</span>
      <span class="bar" aria-hidden="true"><span></span></span>
    </div>
  </header>

  {#if cov.before}<EdgeRow edge={cov.before} where="before" />{/if}

  {#if card.lines}
    <ol class="lines" role="list" aria-label="Original lines">
      {#each card.lines as line (line.n)}
        <li>
          <span class="n">{line.n}</span>
          <code class="t"><LineText text={line.text} terms={card.matched_terms} {log} /></code>
          {#if line.job || line.step !== undefined || line.key}
            {@const ctx = [
              line.job ? ("text" in line.job ? `job ${line.job.text}` : "job withheld") : null,
              line.step !== undefined ? `step ${line.step}` : null,
              line.key ? ("text" in line.key ? `key ${line.key.text}` : "key withheld") : null,
            ].filter((x) => x !== null)}
            <span class="ctx"><LineText text={ctx.join(" · ")} /></span>
          {/if}
        </li>
      {/each}
    </ol>
  {:else if card.entry}
    <dl class="entry">
      {#each rows as r (r.label)}
        <div>
          <dt>{r.label}</dt>
          <dd class:withheld={r.v?.withheld}><code><LineText text={r.v?.text ?? ""} /></code></dd>
        </div>
      {/each}
    </dl>
  {/if}

  {#if cov.after}<EdgeRow edge={cov.after} where="after" />{/if}

  <footer>
    <span class="terms"><span class="k">matched</span>{#each card.matched_terms as t (t)}<span class="chip">{t}</span>{/each}</span>
    {#if common}<span class="flag warn">only common words</span>{/if}
    {#if cov.redacted_inline}<span class="flag warn">holds a redaction marker</span>{/if}
    {#if cov.last_line_may_be_cut}<span class="flag warn">last line may be cut</span>{/if}
    {#if cov.extent && cov.extent !== "complete"}<span class="flag warn">log extent: {cov.extent}</span>{/if}
    {#if cov.lines_complete === false}<span class="flag warn">not every changed line is listed</span>{/if}
    {#if cov.basis === "run_head_sha"}<span class="flag">run-head source, not checkout evidence</span>{/if}
    {#if cov.entry_fields_only}<span class="flag">fields only; the line itself is not kept</span>{/if}
  </footer>
</article>

<style>
  .card {
    position: relative;
    background: color-mix(in oklab, var(--surface) 94%, transparent);
    border: 1px solid var(--rule);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    overflow: hidden;
    transition:
      transform 0.45s var(--ease),
      box-shadow 0.45s var(--ease),
      border-color 0.3s var(--ease);
    scroll-margin-top: 110px;
  }
  .card::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 3px;
    background: var(--ink-3);
    transition: width 0.4s var(--ease);
  }
  .side-failed::before {
    background: var(--coral);
  }
  .side-baseline::before {
    background: var(--green);
  }
  .card.active {
    transform: translateY(-3px);
    box-shadow: var(--shadow-lift);
    border-color: color-mix(in oklab, var(--ink-3) 60%, var(--rule));
  }
  .card.active::before {
    width: 5px;
  }
  @media (hover: hover) {
    .card:hover {
      transform: translateY(-3px);
      box-shadow: var(--shadow-lift);
      border-color: color-mix(in oklab, var(--ink-3) 60%, var(--rule));
    }
    .card:hover::before {
      width: 5px;
    }
    .card:hover .rank {
      color: var(--ink);
    }
    .lines li:hover {
      background: color-mix(in oklab, var(--surface-2) 90%, transparent);
    }
  }
  header {
    display: grid;
    grid-template-columns: auto 1fr auto;
    gap: 14px;
    align-items: center;
    padding: 14px 16px 10px 18px;
  }
  .rank {
    font: 600 30px/1 var(--font-display);
    font-variation-settings: "opsz" 144;
    color: var(--ink-3);
    min-width: 1.4ch;
    transition: color 0.3s var(--ease);
  }
  .where {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 14px;
    color: var(--ink-2);
  }
  .where strong {
    color: var(--ink);
    font-weight: 600;
  }
  .span {
    font: 500 12.5px/1.5 var(--font-mono);
    color: var(--ink-3);
    overflow-wrap: anywhere;
  }
  .sep {
    margin: 0 6px;
    color: var(--ink-3);
  }
  .score {
    display: grid;
    justify-items: end;
    gap: 2px;
    min-width: 92px;
  }
  .score .label {
    font: 500 10.5px/1 var(--font-mono);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--ink-3);
  }
  .score .value {
    font: 600 15px/1.1 var(--font-mono);
  }
  .bar {
    width: 92px;
    height: 4px;
    border-radius: 4px;
    background: var(--rule-2);
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    width: calc(var(--share) * 100%);
    background: var(--ink-2);
    border-radius: inherit;
    transform-origin: left;
    transition: transform 0.6s var(--ease);
  }
  .side-failed .bar span {
    background: var(--coral);
  }
  .side-baseline .bar span {
    background: var(--green);
  }
  .lines {
    list-style: none;
    margin: 0;
    padding: 4px 0;
    font: 400 13px/1.65 var(--font-mono);
  }
  .lines li {
    display: grid;
    grid-template-columns: 4.2ch 1fr;
    gap: 12px;
    padding: 0 16px 0 14px;
    transition: background 0.2s var(--ease);
  }
  .n {
    color: var(--ink-3);
    text-align: right;
    user-select: none;
    font-variant-numeric: tabular-nums;
  }
  .t {
    font: inherit;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--ink);
  }
  .ctx {
    grid-column: 2;
    font-size: 11.5px;
    color: var(--ink-3);
  }
  .entry {
    margin: 0;
    padding: 6px 18px 10px;
    display: grid;
    gap: 4px;
  }
  .entry div {
    display: grid;
    grid-template-columns: 9ch 1fr;
    gap: 12px;
    font: 400 13px/1.5 var(--font-mono);
  }
  dt {
    color: var(--ink-3);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  dd code {
    font: inherit;
  }
  dd.withheld {
    color: var(--amber);
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    padding: 10px 16px 14px 18px;
    border-top: 1px solid var(--rule-2);
  }
  .terms {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 5px;
    align-items: center;
    margin-right: auto;
  }
  .terms .k {
    font: 500 11px/1 var(--font-mono);
    color: var(--ink-3);
    margin-right: 3px;
  }
  .flag {
    font: 500 11.5px/1.4 var(--font-mono);
    color: var(--ink-2);
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--rule-2);
  }
  .flag.warn {
    color: var(--amber);
    background: color-mix(in oklab, var(--amber-wash) 80%, transparent);
    border-color: color-mix(in oklab, var(--amber) 30%, transparent);
  }
  @media (max-width: 560px) {
    header {
      grid-template-columns: auto 1fr;
    }
    .score {
      grid-column: 1 / -1;
      grid-template-columns: auto auto 1fr;
      justify-items: start;
      align-items: center;
      gap: 8px;
    }
    .bar {
      width: 100%;
    }
    .lines li {
      grid-template-columns: 3.4ch 1fr;
      gap: 8px;
      padding: 0 10px;
    }
  }
</style>
