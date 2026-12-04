<script lang="ts">
  // Ask a new question: three files (or the synthetic example) and a
  // question, ranked in this tab by the Go retriever compiled to WebAssembly,
  // and shown in the workspace. What is chosen and typed is held in this
  // component's state, and copied into the retriever's memory to be ranked;
  // this page does not upload or store it or put it in the address. Forget
  // or leaving the page clears it from the form and the cards; the retriever
  // keeps its copies until it reuses that memory, or the tab is reloaded or
  // closed.
  import { flushSync, onDestroy, tick } from "svelte";
  import Workspace from "./Workspace.svelte";
  import { LIMITS, MAX_QUESTION_BYTES, REFUSALS, ROLES, ROLE_LABELS, precheck, questionBytes, rank, readBounded, refusal, type Refused, type Retrieve, type Role } from "../lib/ask.ts";
  import { EXAMPLE_CASES, loadExample, type ExampleId } from "../lib/examples.ts";
  import { DEMO_CASES } from "../lib/demo.ts";
  import { sha256Hex } from "../lib/digest.ts";
  import type { View } from "../lib/view.ts";
  import { commonOnly, listedCommonWords, matchState } from "../lib/matching.ts";

  let { example = null, onhome }: { example?: ExampleId | null; onhome: () => void } = $props();

  type Chosen = { bytes: Uint8Array; over: boolean; sha256: string | null };
  let files = $state<Partial<Record<Role, Chosen>>>({});
  let source = $state<ExampleId | "files" | null>(null);
  let question = $state("");
  let busy = $state(false);
  let status = $state("");
  let refused = $state<Refused | null>(null);
  let result = $state<{ view: View; inputs: { label: string; bytes: number; sha256: string | null }[] } | null>(null);
  let pickers: Partial<Record<Role, HTMLInputElement>> = {};
  let questionInput: HTMLInputElement;
  let examplesGroup: HTMLElement;

  // Which work may still change the page. A ranking applies only while it is
  // the latest and neither the files nor the question have changed since it
  // began (ranking). A file's read applies only if it is its slot's latest and
  // nothing replaced the files as a whole since (epoch: an example, Forget,
  // leaving). An example's load applies only if nothing was chosen since
  // (exampleAt). A ranking cancels neither.
  let ranking = 0;
  let epoch = 0;
  let exampleAt = 0;
  const readAt: Record<Role, number> = { failed: 0, baseline: 0, supplement: 0 };

  // What a ranking showed, or is still loading the retriever or waiting to
  // paint for, is stale: it is dropped, and Rank is free for what the page
  // now holds.
  function stale() {
    ranking++;
    busy = false;
    result = null;
    status = "";
  }

  // The files changed, or are about to: any refusal is stale too.
  function changed() {
    stale();
    refused = null;
  }

  // The question changed, by any edit the box's binding sees. A refusal of a
  // file or of the example that could not be read still holds: only a change
  // of the files, or Rank, replaces it.
  function edited(q: string) {
    question = q;
    stale();
    if (refused?.code !== "unreadable" && refused?.code !== "example_unavailable") refused = null;
  }

  async function useExample(id: ExampleId) {
    const mine = ++exampleAt;
    epoch++;
    changed();
    const chosen: Partial<Record<Role, Chosen>> = {};
    try {
      const loaded = await loadExample(id);
      for (const r of ROLES) chosen[r] = { bytes: loaded[r], over: false, sha256: await sha256Hex(loaded[r].slice().buffer) };
    } catch {
      if (mine === exampleAt) refused = refusal("example_unavailable");
      return;
    }
    if (mine !== exampleAt) return;
    files = chosen;
    source = id;
    changed();
  }

  // A route to #ask/case-x picks that example.
  $effect(() => {
    if (example) useExample(example);
  });

  function choose(r: Role) {
    const p = pickers[r];
    if (!p) return;
    p.value = "";
    p.click();
  }

  async function picked(r: Role) {
    const p = pickers[r];
    const file = p?.files?.[0];
    // The File stays readable; the input forgets it at once, so that the
    // browser has no chosen path to keep in its saved page state.
    if (p) p.value = "";
    if (!file) return;
    exampleAt++;
    const mine = ++readAt[r], ep = epoch;
    // Your own files replace the example as a whole, so that no two sources
    // are mixed by accident.
    if (source !== "files") files = {};
    source = "files";
    changed();
    let chosen: Chosen;
    try {
      const b = await readBounded(file, r);
      chosen = { ...b, sha256: await sha256Hex(b.bytes.slice().buffer) };
    } catch {
      if (mine === readAt[r] && ep === epoch) refused = refusal("unreadable");
      return;
    }
    if (mine !== readAt[r] || ep !== epoch) return;
    files = { ...files, [r]: chosen };
    changed();
  }

  function clear() {
    exampleAt++;
    epoch++;
    files = {};
    source = null;
    question = "";
    changed();
    for (const p of Object.values(pickers)) if (p) p.value = "";
  }

  // Forget removes its own button: focus goes to the first example.
  async function forget() {
    clear();
    await tick();
    examplesGroup?.querySelector("button")?.focus();
  }

  // A page kept for Back and Forward (the back/forward cache) keeps its
  // memory, so the files and the question are cleared before it is put away.
  function pagehide(e: PageTransitionEvent) {
    if (e.persisted) flushSync(clear);
  }

  // Leaving the page drops whatever is still being read, loaded or ranked.
  onDestroy(() => {
    exampleAt++;
    epoch++;
    ranking++;
  });

  const kib = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(0)} MiB` : `${(n / 1024).toFixed(0)} KiB`);
  function stateOf(r: Role): string {
    const f = files[r];
    if (!f) return "not chosen";
    if (f.over) return `over the ${kib(LIMITS[r])} limit; it will be refused`;
    return `${f.bytes.byteLength.toLocaleString("en")} bytes${f.sha256 ? ` · sha256 ${f.sha256.slice(0, 12)}` : ""}`;
  }

  const qBytes = $derived(questionBytes(question));

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    const mine = ++ranking;
    const f = files,
      q = question;
    const bytes = { failed: f.failed?.bytes, baseline: f.baseline?.bytes, supplement: f.supplement?.bytes };
    // Missing files and a question the command would refuse are said before
    // the retriever is fetched.
    const early = precheck(bytes, q);
    if (early) {
      refused = early;
      result = null;
      status = "";
      if (early.code !== "missing") questionInput?.focus();
      return;
    }
    refused = null;
    // One ranking at a time: while one loads or waits, Rank is disabled.
    busy = true;
    try {
      status = "Loading the retriever…";
      let retrieve: Retrieve;
      try {
        retrieve = await (await import("../lib/retriever.ts")).loadRetriever();
      } catch {
        if (mine === ranking) {
          refused = refusal("unavailable");
          status = "";
        }
        return;
      }
      if (mine !== ranking) return;
      status = "Ranking…";
      // Let the status paint before the ranking holds the page.
      await tick();
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      if (mine !== ranking) return;
      const t0 = performance.now();
      const asked = rank(retrieve, bytes, q);
      const ms = (performance.now() - t0).toFixed(0);
      if (!asked.ok) {
        refused = asked;
        result = null;
        status = "";
        return;
      }
      result = { view: asked.view, inputs: ROLES.map((r) => ({ label: ROLE_LABELS[r], bytes: f[r]!.bytes.byteLength, sha256: f[r]!.sha256 })) };
      const v = asked.view,
        n = v.cards.length,
        outcome = matchState(v),
        marked = v.cards.filter((c) => commonOnly(v, c)).length;
      status =
        outcome === "no_passages"
          ? `Ranked in ${ms} ms: these files hold no passage to rank, so no card is listed.`
          : outcome === "no_match"
            ? `Ranked in ${ms} ms: no passage shares a word with this question, so no card is listed. That does not mean the question has no answer.`
            : outcome === "common_words_only"
              ? `Ranked in ${ms} ms: no passage of these files shares more than common words with this question; ${listedCommonWords(v)}. ${n === 1 ? "The card is" : "The cards are"} listed by those words alone, which is not evidence that ${n === 1 ? "it bears" : "they bear"} on the question.`
              : `Ranked in ${ms} ms in this tab: ${n} ${n === 1 ? "card" : "cards"} listed, from ${v.ranking.matched} passages that share a word with the question.` +
                (outcome === "unlisted_content"
                  ? " None of the listed cards shares more than common words; passages that do rank below them."
                  : marked > 0
                    ? ` ${marked === 1 ? "One listed card shares" : `${marked} listed cards share`} only common words.`
                    : "");
    } finally {
      // A ranking that a change dropped has already freed Rank, perhaps for
      // a newer one.
      if (mine === ranking) busy = false;
    }
  }

  const suggestion = $derived(source && source !== "files" ? DEMO_CASES.find((c) => c.id === source)?.views[0].question.text : null);
</script>

<svelte:window onpagehide={pagehide} />

<!-- translate="no": a browser's page translation would send the files' text
     and the question to a translation service. -->
<div class="ask" translate="no">
  <div class="wrap top">
    <button class="back" onclick={onhome}><span aria-hidden="true">←</span>Overview</button>
  </div>

  <div class="wrap head">
    <h1>Ask a new question</h1>
    <div class="note" role="note">
      <span class="seal" aria-hidden="true">
        <svg viewBox="0 0 16 16"><path d="M12.6 8.4a4.6 4.6 0 1 1-1.4-3.7" /><path d="M11.8 2.4v2.6H9.2" /></svg>
      </span>
      <p>
        <strong>Ranked in this tab.</strong> The Go retriever, compiled to WebAssembly, checks each file, that the baseline names this failed job, and that the
        supplement checks against both. Then it ranks their passages for your question with BM25: shared words, rarer ones counting more. Common words, from a fixed
        list of English function words such as “the”, “what” and “with”, count too, and the page says when a card shares nothing else with your question. It does not
        answer the question or name a
        cause. This page's code does not upload or store what you choose and type. The page's host sees which of its files are fetched, and when: the retriever on
        the first question, the example when you choose it, and a font file when text on screen, yours included, needs another alphabet. Forget or leaving clears it from the form and the cards; the retriever keeps its
        copies until it reuses that memory, or the tab is reloaded or closed. The browser and its extensions are outside the page's control.
      </p>
    </div>
  </div>

  <section class="wrap evidence" aria-labelledby="evidence-title">
    <h2 id="evidence-title" class="eyebrow">Evidence</h2>
    <div class="examples" role="group" aria-label="The synthetic example" bind:this={examplesGroup}>
      <span class="k">Synthetic example</span>
      {#each EXAMPLE_CASES as c (c.id)}
        <button class:on={source === c.id} aria-pressed={source === c.id} onclick={() => useExample(c.id)}>{c.title}</button>
      {/each}
    </div>
    <p class="or">or your own three files, which this page reads in this tab:</p>
    <ul class="slots" role="list">
      {#each ROLES as r (r)}
        <li class:set={!!files[r] && source === "files"}>
          <button class="pick" onclick={() => choose(r)} aria-describedby="slot-{r}">{ROLE_LABELS[r]}</button>
          <span class="state" id="slot-{r}" aria-live="polite">{source === "files" || !source ? stateOf(r) : `from the synthetic example · ${stateOf(r)}`}</span>
          <input
            bind:this={pickers[r]}
            class="visually-hidden"
            type="file"
            accept=".json,application/json"
            autocomplete="off"
            tabindex="-1"
            aria-hidden="true"
            onchange={() => picked(r)}
          />
        </li>
      {/each}
    </ul>
    {#if source}
      <button class="forget" onclick={forget}>Forget these files and the question</button>
    {/if}
  </section>

  <form class="wrap qform" onsubmit={submit} autocomplete="off">
    <label for="ask-q" class="eyebrow">Question</label>
    <div class="qrow">
      <!-- No spellcheck: some browsers send typed text to a server to check it. -->
      <input
        bind:this={questionInput}
        bind:value={() => question, edited}
        id="ask-q"
        type="text"
        spellcheck="false"
        autocapitalize="off"
        autocomplete="off"
        placeholder={suggestion ? `For example: ${suggestion}` : "The words to look for, as a question"}
      />
      <button class="btn btn-primary" type="submit" disabled={busy}>Rank</button>
    </div>
    <p class="hint">
      {qBytes > MAX_QUESTION_BYTES ? `${qBytes} bytes: a question holds at most ${MAX_QUESTION_BYTES}.` : "Change the question and rank again as often as you like."}
    </p>
    <p class="status" role="status">{status}</p>
    {#if refused}
      <div class="refusal" role="alert">
        <p>{REFUSALS[refused.code]}</p>
        {#if refused.details.length}<p class="codes">codes: {#each refused.details as d, i (d)}{#if i}<span class="sep">,</span>{/if}<code>{d}</code>{/each}</p>{/if}
      </div>
    {/if}
  </form>

  {#if result}
    <!-- If a view that passed the shape check still fails to render, show a
         fixed message: no error text, which could hold the files' content. -->
    {#key result}
      <svelte:boundary onerror={() => {}}>
        <Workspace view={result.view} kind="computed" inputs={result.inputs} onnavigate={() => {}} onclose={() => {}} />
        {#snippet failed()}
          <div class="wrap failed" role="alert">
            <p>This view could not be shown. It may use the contract in a way this prototype does not support.</p>
          </div>
        {/snippet}
      </svelte:boundary>
    {/key}
  {/if}
</div>

<style>
  .ask {
    position: relative;
    z-index: 1;
    padding: 96px 0 24px;
  }
  .top {
    margin-bottom: 14px;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: none;
    border: 0;
    padding: 6px 0;
    font-weight: 560;
    color: var(--ink-2);
  }
  .back span {
    transition: transform 0.3s var(--ease);
  }
  @media (hover: hover) {
    .back:hover span {
      transform: translateX(-4px);
    }
    .examples button:not(.on):hover,
    .pick:hover {
      border-color: var(--ink-3);
      color: var(--ink);
    }
  }
  h1 {
    font-size: clamp(30px, 4vw, 46px);
    margin: 6px 0 16px;
  }
  .note {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    width: fit-content;
    max-width: 100%;
    padding: 14px 18px;
    border-radius: var(--radius);
    border: 1px solid color-mix(in oklab, var(--green) 35%, var(--rule));
    background: color-mix(in oklab, var(--green-wash) 45%, var(--surface));
    font-size: 14.5px;
    line-height: 1.55;
    color: var(--ink-2);
  }
  .note p {
    max-width: 72ch;
  }
  .note strong {
    color: var(--ink);
  }
  .seal {
    flex: none;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--green-wash);
    color: var(--green-ink);
    margin-top: 1px;
  }
  .seal svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .evidence {
    margin-top: 30px;
  }
  .evidence h2 {
    margin-bottom: 10px;
  }
  .examples {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .k {
    font: 500 12px/1 var(--font-mono);
    color: var(--ink-3);
    margin-right: 6px;
  }
  .examples button,
  .pick {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 999px;
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 92%, transparent);
    color: var(--ink-2);
    font-weight: 560;
    transition: border-color 0.2s var(--ease), color 0.2s, background 0.2s;
  }
  .examples button.on {
    background: var(--ink);
    border-color: var(--ink);
    color: var(--bg);
  }
  .or {
    margin: 14px 0 8px;
    font-size: 14px;
    color: var(--ink-2);
  }
  .slots {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .slots li {
    display: grid;
    gap: 6px;
    align-content: start;
    padding: 12px;
    border-radius: var(--radius-s);
    border: 1px dashed var(--rule);
    background: color-mix(in oklab, var(--surface) 70%, transparent);
  }
  .slots li.set {
    border-style: solid;
    border-color: color-mix(in oklab, var(--green) 45%, var(--rule));
  }
  .pick {
    justify-self: start;
    border-radius: 9px;
  }
  .state {
    font: 500 12px/1.45 var(--font-mono);
    color: var(--ink-3);
    overflow-wrap: anywhere;
  }
  .forget {
    margin-top: 10px;
    background: none;
    border: 0;
    padding: 4px 0;
    font-size: 13.5px;
    color: var(--ink-2);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .qform {
    margin-top: 26px;
  }
  .qform label {
    display: block;
    margin-bottom: 8px;
  }
  .qrow {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
  }
  .qrow input {
    flex: 1 1 340px;
    min-width: 0;
    min-height: 48px;
    padding: 0 16px;
    border-radius: 12px;
    border: 1px solid var(--rule);
    background: var(--raise);
    color: var(--ink);
    font: 500 clamp(16px, 1.8vw, 19px) / 1.2 var(--font-display);
    font-variation-settings: "opsz" 48;
  }
  .qrow input::placeholder {
    color: var(--ink-3);
  }
  .qrow input:focus-visible {
    border-color: var(--focus);
    border-radius: 12px;
  }
  .btn[disabled] {
    opacity: 0.6;
    cursor: progress;
  }
  .hint {
    margin-top: 8px;
    font-size: 12.5px;
    color: var(--ink-3);
  }
  .status {
    margin-top: 6px;
    min-height: 1.6em;
    font-size: 14px;
    color: var(--ink-2);
  }
  .failed {
    padding: 24px 0 48px;
  }
  .refusal {
    margin-top: 8px;
    max-width: 72ch;
    padding: 12px 14px;
    border-radius: var(--radius-s);
    border: 1px solid color-mix(in oklab, var(--amber) 45%, var(--rule));
    background: color-mix(in oklab, var(--amber-wash) 55%, var(--surface));
    font-size: 14px;
    color: var(--ink);
  }
  .codes {
    margin-top: 4px;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    font-size: 12.5px;
    color: var(--ink-3);
  }
  .codes .sep {
    margin-left: -4px;
  }
  .codes code {
    font: 500 11.5px/1.4 var(--font-mono);
    padding: 1px 6px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--rule-2);
    color: var(--ink-2);
  }
  @media (max-width: 820px) {
    .ask {
      padding-top: 84px;
    }
    .slots {
      grid-template-columns: 1fr;
    }
    .note {
      padding: 12px 14px;
      font-size: 13.5px;
    }
  }
</style>
