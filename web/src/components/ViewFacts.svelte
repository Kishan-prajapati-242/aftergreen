<script lang="ts">
  // What a view states about itself: its fixed statements, the inputs it is
  // bound to, how it was ranked, and, for an imported file, its digest.
  import type { View } from "../lib/view.ts";
  import { short } from "../lib/labels.ts";

  let { view, file = null, kind = "demo" }: { view: View; file?: { sha256: string | null; bytes: number } | null; kind?: "demo" | "imported" } = $props();
  // An imported view's facts are what the file says; nothing here checked them.
  const claimed = $derived(kind === "imported");
  const inputs = $derived([
    { label: "Failed bundle", doc: view.inputs.failed },
    { label: "Baseline", doc: view.inputs.baseline },
  ]);
  const classLabel = (c: string) => (c === "simulated" ? "simulated" : "collected from a public repository");
</script>

<div class="facts">
  <section>
    <h3 class="eyebrow">Statements in this view</h3>
    <ol class="statements">
      {#each view.statements as s, i (i)}<li>{s}</li>{/each}
    </ol>
  </section>

  <section>
    <h3 class="eyebrow">{claimed ? "Inputs the file names" : "Inputs it is bound to"}</h3>
    <dl>
      {#each inputs as i (i.label)}
        <div>
          <dt>{i.label}</dt>
          <dd>
            <span class="badge" class:sim={i.doc.evidence_class === "simulated"}>{classLabel(i.doc.evidence_class)}</span>
            <code title={i.doc.evidence_sha256}>evidence {short(i.doc.evidence_sha256)}</code>
            <code title={i.doc.head_sha}>head {short(i.doc.head_sha, 7)}</code>
          </dd>
        </div>
      {/each}
      <div>
        <dt>Supplement</dt>
        <dd>
          <span class="badge" class:sim={view.inputs.supplement.requests === 0}>{view.inputs.supplement.requests} {view.inputs.supplement.requests === 1 ? "request" : "requests"} recorded</span>
          <code>{view.inputs.supplement.outcome}</code>
          <code title={view.inputs.supplement.sha256}>sha256 {short(view.inputs.supplement.sha256)}</code>
        </dd>
      </div>
    </dl>
  </section>

  <section>
    <h3 class="eyebrow">{claimed ? "How the file says it was ranked" : "How it was ranked"}</h3>
    <p>
      {claimed ? "The file says: by the Go retriever" : "By the Go retriever, when the demo was made"}, with BM25 (k1 {view.index.k1}, b {view.index.b}) over {view.index.passages} passages of up to
      {view.index.passage_lines} lines. {view.ranking.matched} matched the question's words, and {view.ranking.listed} {view.ranking.listed === 1 ? "is" : "are"} listed (k = {view.k}). Relevance bars are drawn relative to rank 1.
    </p>
  </section>

  {#if file}
    <section>
      <h3 class="eyebrow">This file</h3>
      <p>
        {file.bytes.toLocaleString("en")} bytes{#if file.sha256}, SHA-256 <code class="hash">{file.sha256}</code>, computed in this tab.{:else}. No SHA-256: this browser
          offered no digest here.{/if}
      </p>
    </section>
  {/if}
</div>

<style>
  .facts {
    display: grid;
    gap: 26px;
  }
  h3 {
    margin-bottom: 10px;
  }
  .statements {
    margin: 0;
    padding-left: 18px;
    display: grid;
    gap: 8px;
    font-size: 13.5px;
    line-height: 1.5;
    color: var(--ink-2);
  }
  dl {
    margin: 0;
    display: grid;
    gap: 10px;
  }
  dt {
    font-size: 13px;
    font-weight: 600;
  }
  dd {
    margin: 4px 0 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  dd code,
  .hash {
    font: 500 11.5px/1.4 var(--font-mono);
    color: var(--ink-2);
    background: var(--surface-2);
    border: 1px solid var(--rule-2);
    border-radius: 6px;
    padding: 1px 6px;
  }
  .hash {
    display: inline;
    overflow-wrap: anywhere;
  }
  .badge {
    font: 500 11.5px/1.4 var(--font-mono);
    padding: 1px 7px;
    border-radius: 6px;
    background: color-mix(in oklab, var(--coral-wash) 80%, transparent);
    color: var(--coral-ink);
    border: 1px solid color-mix(in oklab, var(--coral) 30%, transparent);
  }
  .badge.sim {
    background: var(--surface-2);
    color: var(--ink-2);
    border-color: var(--rule-2);
  }
  p {
    font-size: 13.5px;
    line-height: 1.55;
    color: var(--ink-2);
  }
</style>
