<script lang="ts">
  // The investigation workspace for one view: its question, where it came
  // from and whether it was checked, the ranked cards with their citations
  // and gaps, filters by source and side, and the view's own statements. A
  // computed view (ranked in this tab, on the new-question page) is shown
  // under that page's own heading, note and form.
  import { tick } from "svelte";
  import { flip } from "svelte/animate";
  import { fade, fly } from "svelte/transition";
  import type { Card, View } from "../lib/view.ts";
  import { DEMO_CASES } from "../lib/demo.ts";
  import { rowLabel, rowState } from "../lib/labels.ts";
  import { motion } from "../lib/motion.svelte.ts";
  import { announce } from "../lib/announce.svelte.ts";
  import { commonOnly, listedCommonWords, matchState } from "../lib/matching.ts";
  import EvidenceCard from "./EvidenceCard.svelte";
  import CoverageMap from "./CoverageMap.svelte";
  import ViewFacts from "./ViewFacts.svelte";
  import LineText from "./LineText.svelte";

  type Props = {
    view: View;
    kind: "demo" | "imported" | "computed";
    demo?: { caseIndex: number; viewIndex: number } | null;
    file?: { sha256: string | null; bytes: number } | null;
    inputs?: { label: string; bytes: number; sha256: string | null }[] | null;
    onnavigate: (hash: string) => void;
    onclose: () => void;
  };
  let { view, kind, demo = null, file = null, inputs = null, onnavigate, onclose }: Props = $props();

  const key = (c: { input: string; side: string; source: string }) => `${c.input}|${c.side}|${c.source}`;
  let hidden = $state<string[]>([]);
  let side = $state<"both" | "failed" | "baseline">("both");
  let active = $state<number | null>(null);

  // A new view starts with every source shown.
  $effect(() => {
    view;
    hidden = [];
    side = "both";
    active = null;
  });

  const listed = $derived.by(() => {
    const m = new Map<string, number>();
    for (const c of view.cards) m.set(key(c), (m.get(key(c)) ?? 0) + 1);
    return m;
  });
  const shown = $derived(view.cards.filter((c) => !hidden.includes(key(c)) && (side === "both" || c.side === side)));
  const max = $derived(view.cards[0]?.score ?? 1);
  const d = (ms: number) => (motion.still ? 0 : ms);

  // What the filters now show, said in the page's status region.
  function sayShown() {
    const n = shown.length, all = view.cards.length;
    announce(n === all ? `All ${all} ${all === 1 ? "card" : "cards"} shown.` : `${n} of ${all} cards shown.`);
  }
  function toggle(k: string) {
    hidden = hidden.includes(k) ? hidden.filter((x) => x !== k) : [...hidden, k];
    sayShown();
  }
  function setSide(v: typeof side) {
    side = v;
    sayShown();
  }

  // A map button goes to its card: the card comes into view and takes focus,
  // so that a screen reader reads it and the next Tab starts from it. Escape
  // on the card returns to the button, to go on through the map.
  let returnTo: HTMLElement | null = null;
  function pick(rank: number | null, scroll: boolean) {
    active = rank;
    if (scroll && rank !== null) {
      const from = document.activeElement;
      const card = document.getElementById(`card-${rank}`);
      if (!card) return;
      card.scrollIntoView({ behavior: motion.still ? "auto" : "smooth", block: "center" });
      returnTo = from instanceof HTMLElement && from.closest(".map") ? from : null;
      card.focus({ preventScroll: true });
      // Focus leaving the map button cleared the highlight; keep it while
      // the card has focus.
      active = rank;
      card.addEventListener("blur", () => active === rank && (active = null), { once: true });
    }
  }
  function cardKey(e: KeyboardEvent) {
    if (e.key !== "Escape" || !returnTo?.isConnected) return;
    if (!(document.activeElement instanceof HTMLElement) || !document.activeElement.matches("article.card")) return;
    e.preventDefault();
    returnTo.focus();
  }

  // After "Show every card", the button is gone; focus goes to the list's
  // heading rather than to the page.
  let cardsHeading: HTMLElement;
  function showAll() {
    hidden = [];
    setSide("both");
    tick().then(() => cardsHeading?.focus());
  }

  const demoCase = $derived(demo ? DEMO_CASES[demo.caseIndex] : null);
  // The filters and the view's facts are panels on wide screens, and folds
  // that start closed on narrow ones, so that the cards come first there.
  const wideQuery = typeof matchMedia === "function" ? matchMedia("(min-width: 821px)") : null;
  let wide = $state(wideQuery?.matches ?? true);
  $effect(() => {
    if (!wideQuery) return;
    const on = () => (wide = wideQuery.matches);
    wideQuery.addEventListener("change", on);
    return () => wideQuery.removeEventListener("change", on);
  });

  // The side choice is a radio group: arrow keys move the choice, and Tab
  // moves past it.
  const SIDES = ["both", "failed", "baseline"] as const;
  function sideKey(e: KeyboardEvent) {
    const i = SIDES.indexOf(side);
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    setSide(SIDES[(i + step + SIDES.length) % SIDES.length]);
    (e.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-side="${side}"]`)?.focus();
  }

  // The cases and questions are links to their own addresses, so a change of
  // view is a navigation: focus stays on the link that was followed, and the
  // new view is said in the status region instead.
  let said: View | null = null;
  $effect(() => {
    // The new-question page says its own result.
    if (view === said || kind === "computed") return;
    said = view;
    const n = view.cards.length;
    const cards = `${n} ${n === 1 ? "card" : "cards"} listed.`;
    if (kind === "demo" && demoCase && demo) {
      announce(`${demoCase.title}, question ${demo.viewIndex + 1} of ${demoCase.views.length}: ${view.question.text} ${cards}`);
    } else {
      const m = matchState(view);
      const said =
        m === "common_words_only"
          ? " No passage of its inputs shares more than common words with its question."
          : m === "unlisted_content"
            ? " None of its listed cards shares more than common words with its question."
            : "";
      announce(`Saved view opened. Unverified: this page checked only its shape. ${cards}${said}`);
    }
  });

  // How many passages matched and how many cards are listed, in words; for a
  // v1 view, also how many matched passages share more than common words.
  const counts = $derived.by(() => {
    const { matched, listed, content_matched: cm } = view.ranking;
    const of = `${matched} of ${view.index.passages} passages share a word with the question`;
    if (view.index.passages === 0) return `these inputs hold no passage to rank, so no card is listed`;
    if (matched === 0) return `no passage shares a word with the question, so no card is listed`;
    const base = listed === matched ? `${of}, and ${listed === 1 ? "it is" : `all ${listed} are`} listed` : `${of}, and ${listed === 1 ? "the first is" : `the first ${listed} are`} listed`;
    if (cm === undefined || cm === matched) return base;
    if (cm === 0) return `${base}; none of them shares more than common words with it`;
    return `${base}; ${cm === 1 ? "one of them shares" : `${cm} of them share`} a word other than a common one`;
  });
  // What the view says about its matches (contract v1), and the common words
  // its cards share.
  const match = $derived(matchState(view));
  const common = $derived(listedCommonWords(view));
  const command = `(cd collector && go run ./cmd/aftergreen-retrieve -check VIEW FAILED_BUNDLE BASELINE SUPPLEMENT)`;
  const ask = `(cd collector && go run ./cmd/aftergreen-retrieve -q "QUESTION" -schema aftergreen.retrieval.v1 -out ../imports/retrieval/NAME.json FAILED_BUNDLE BASELINE SUPPLEMENT)`;
</script>

<svelte:window onkeydown={cardKey} />

<!-- A saved or ranked view holds someone's own evidence: no page translation,
     which would send its text to a translation service. -->
<div class="workspace" class:computed={kind === "computed"} translate={kind === "demo" ? undefined : "no"}>
  {#if kind !== "computed"}
  <div class="wrap top">
    <button class="back" onclick={() => (kind === "imported" ? onclose() : onnavigate(""))}>
      <span aria-hidden="true">←</span>{kind === "imported" ? "Close this view" : "Overview"}
    </button>

    {#if kind === "demo" && demoCase && demo}
      <nav aria-label="Synthetic cases">
        <ul class="cases">
          {#each DEMO_CASES as c, i (c.id)}
            <li><a href="#demo/{c.id}/1" class:on={i === demo.caseIndex} aria-current={i === demo.caseIndex ? "true" : undefined}>{c.title}</a></li>
          {/each}
        </ul>
      </nav>
    {/if}
  </div>

  <div class="wrap">
    {#if kind === "demo"}
      <div class="provenance ok" role="note">
        <span class="seal" aria-hidden="true">S</span>
        <p>
          <strong>Synthetic demo.</strong> These views were built from simulated inputs by the Go retriever, and its test
          (<code>go test ./retrieve -run TestDemoViews</code>) checks them against those inputs. This page checks only their shape.
        </p>
      </div>
    {:else}
      <div class="provenance unverified" role="note">
        <span class="seal" aria-hidden="true">!</span>
        <div>
          <p>
            <strong>Unverified view.</strong> This page read the file in this tab and checked its shape. It did not run the Go check, so it cannot show that the
            cards follow from their inputs, or that the file was not edited.
          </p>
          <details>
            <summary>Verify it with the Go command</summary>
            <code class="cmd">{command}</code>
            <p class="hint">This page's code did not upload or store it. Closing the view, or reloading, forgets it.</p>
          </details>
        </div>
      </div>
    {/if}
  </div>
  {/if}

  <section class="wrap question" aria-labelledby="question-text">
    <p class="eyebrow">{kind === "demo" && demoCase ? `${demoCase.title} · synthetic · questions` : kind === "computed" ? "Ranked in this tab, for your question" : "Question in this view"}</p>
    {#if kind === "demo" && demoCase && demo}
      <nav aria-label="Questions in {demoCase.title}">
        <ul class="asks">
          {#each demoCase.views as v, i (i)}
            <li><a href="#demo/{demoCase.id}/{i + 1}" class:on={i === demo.viewIndex} aria-current={i === demo.viewIndex ? "page" : undefined}>{v.question.text}</a></li>
          {/each}
        </ul>
      </nav>
      <p class="summary">{demoCase.summary}</p>
      <h1 id="question-text" class="visually-hidden">{view.question.text}</h1>
    {:else}
      <!-- On the new-question page this sits under the page's own h1. -->
      <svelte:element this={kind === "computed" ? "h2" : "h1"} id="question-text" class="qtext"><LineText text={view.question.text} /></svelte:element>
    {/if}
    <div class="tokens">
      <span class="k">words ranked</span>
      {#each view.question.tokens as t (t)}<span class="chip">{t}</span>{/each}
    </div>
    <p class="honest">
      {#if kind === "computed"}
        Ranked just now in this tab, by the Go retriever compiled to WebAssembly: {counts}. A score counts shared words, rarer ones more; common words such as “the”
        count too. It does not answer the question or name a cause.
      {:else}
        {kind === "demo" ? "Ranked by the Go retriever when the demo was made" : "The file says the Go retriever ranked it"}: {counts}. It does not answer the question
        or name a cause.
      {/if}
    </p>
    {#if kind !== "computed"}
      <div class="another">
        <a class="ask-link" href={kind === "demo" && demoCase ? `#ask/${demoCase.id}` : "#ask"}>
          {kind === "demo" && demoCase ? `Ask a new question of ${demoCase.title}'s files, in this tab` : "Ask a new question of three files, in this tab"}
          <span aria-hidden="true">→</span>
        </a>
        <details>
          <summary>Or make a view with the Go command</summary>
          <code class="cmd">{ask}</code>
          <p class="hint">Then open the file it writes here, with “Open a saved view”.</p>
        </details>
      </div>
    {/if}
  </section>

  <div class="wrap grid">
    {#snippet mapBody()}
      <div class="block">
        <p class="eyebrow">Where the cards sit</p>
        <CoverageMap cards={shown} {active} onpick={pick} />
      </div>
    {/snippet}
    {#snippet filterBody()}
      <div class="block">
        <p class="eyebrow">Side</p>
        <div class="segmented" role="radiogroup" aria-label="Side" tabindex="-1" onkeydown={sideKey}>
          {#each [["both", "Both"], ["failed", "Failed"], ["baseline", "Baseline"]] as [v, label] (v)}
            <button role="radio" data-side={v} aria-checked={side === v} tabindex={side === v ? 0 : -1} class:on={side === v} class="side-{v}" onclick={() => setSide(v as typeof side)}>
              {#if v !== "both"}<span class="side-dot {v}"></span>{/if}{label}
            </button>
          {/each}
        </div>
      </div>
      <div class="block">
        <p class="eyebrow">Sources</p>
        <ul class="sources" role="list">
          {#each view.index.sources as r (key(r))}
            {@const n = listed.get(key(r)) ?? 0}
            <li class="side-{r.side}" class:zero={n === 0}>
              <label>
                <input type="checkbox" checked={!hidden.includes(key(r))} disabled={n === 0} onchange={() => toggle(key(r))} />
                <span class="side-dot"></span>
                <span class="name">{rowLabel(r)}</span>
                <span class="count" title="{n} listed of {r.passages} indexed passages">{n}<small>/{r.passages}</small></span>
              </label>
              <span class="state">{rowState(r)}</span>
            </li>
          {/each}
        </ul>
        <p class="hint">Listed cards / indexed passages. A source's state says when its log is missing or its file was not compared.</p>
      </div>
    {/snippet}
    <!-- On wide screens this panel stays in view, so a card under the pointer
         lights its place in the map. -->
    <aside class="filters" aria-label="Map and filters">
      {#if wide}
        {@render mapBody()}
        {@render filterBody()}
      {:else}
        <details class="fold">
          <summary class="eyebrow">Map and filters</summary>
          {@render mapBody()}
          {@render filterBody()}
        </details>
      {/if}
    </aside>

    <section class="cards" aria-label="Ranked evidence">
      <div class="cards-head">
        <h2 bind:this={cardsHeading} tabindex="-1">Ranked evidence</h2>
        {#if kind === "imported"}<span class="unverified-chip" title="This page checked the file's shape only">unverified</span>{/if}
        <span class="count">{shown.length} of {view.cards.length} cards</span>
      </div>
      <!-- Said before the cards: what their shared words are worth. The cards
           stay listed and in their order. -->
      {#if match === "common_words_only"}
        <div class="empty nomatch" in:fade={{ duration: d(200) }}>
          <p>
            <strong>These inputs gave no matching evidence beyond common words.</strong> Every passage that shares a word with this question shares only common words
            with it: {common}. That is not evidence that {view.cards.length === 1 ? "it bears" : "they bear"} on the question, and it does not mean the question has no
            answer.
          </p>
          <p class="hint">
            {view.cards.length === 1 ? "The card below is" : "The cards below are"} listed by those words alone. Only these inputs' log lines and changed workflow and
            package lines are ranked, not their run details; a question in the words such evidence uses may find more.
          </p>
        </div>
      {:else if match === "unlisted_content"}
        <div class="empty nomatch" in:fade={{ duration: d(200) }}>
          <p>
            <strong>None of the listed cards shares more than common words with this question.</strong>
            {view.ranking.content_matched === 1 ? "One passage that shares another word ranks" : `${view.ranking.content_matched} passages that share other words rank`} below
            them and {view.ranking.content_matched === 1 ? "is" : "are"} not listed.
          </p>
          <p class="hint">The Go command lists up to 50 cards: <code>-k 50 -schema aftergreen.retrieval.v1</code>.</p>
        </div>
      {/if}
      <!-- Only a mouse hovers: a touch would lift a card on every scroll. -->
      <ul class="list" role="list">
        {#each shown as card (card.rank)}
          <li
            class="slot"
            animate:flip={{ duration: d(420) }}
            in:fly={{ y: 18, duration: d(380), delay: d(Math.min(card.rank, 8) * 30) }}
            out:fade={{ duration: d(160) }}
            onpointerenter={(e) => e.pointerType === "mouse" && (active = card.rank)}
            onpointerleave={(e) => e.pointerType === "mouse" && (active = null)}
          >
            <EvidenceCard {card} {max} active={active === card.rank} common={commonOnly(view, card)} />
          </li>
        {/each}
      </ul>
      {#if view.cards.length === 0 && view.index.passages === 0}
        <div class="empty nomatch" in:fade={{ duration: d(200) }}>
          <p><strong>These inputs hold no passage to rank,</strong> so no card is listed.</p>
          <p class="hint">Each source's state, in the map and filters, says whether its log is missing or its file was not compared.</p>
        </div>
      {:else if view.cards.length === 0}
        <!-- Nothing matched at all: say so, not that filters hide cards. -->
        <div class="empty nomatch" in:fade={{ duration: d(200) }}>
          <p><strong>No passage shares a word with this question,</strong> so no card is listed.</p>
          <p class="hint">
            BM25 lists only passages that hold at least one of the question's words. That does not mean the question has no answer: only these inputs' log lines and
            changed workflow and package lines are ranked, and other words may find something in them.
          </p>
        </div>
      {:else if shown.length === 0}
        <div class="empty" in:fade={{ duration: d(200) }}>
          <p>No card from the chosen sources and side.</p>
          <button class="btn btn-quiet" onclick={showAll}>Show every card</button>
        </div>
      {/if}
    </section>

    <aside class="about" aria-label="About this view">
      {#if wide}
        <!-- The panel opens on its first section, as the map panel does; its
             name, "About this view", is the aside's label. -->
        <ViewFacts {view} {file} ranked={inputs} {kind} />
      {:else}
        <details class="fold">
          <summary class="eyebrow">About this view</summary>
          <ViewFacts {view} {file} ranked={inputs} {kind} />
        </details>
      {/if}
    </aside>
  </div>
</div>

<style>
  .workspace {
    position: relative;
    z-index: 1;
    padding: 96px 0 80px;
  }
  /* Under the new-question page's own heading and form. */
  .workspace.computed {
    padding-top: 12px;
  }
  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 14px 22px;
    margin-bottom: 18px;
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
    .cases a:not(.on):hover {
      background: var(--surface-2);
      color: var(--ink);
    }
    .asks a:hover {
      border-color: var(--ink-3);
      color: var(--ink);
      transform: translateY(-2px);
    }
    .sources li:hover {
      background: var(--surface-2);
    }
  }
  .cases {
    display: flex;
    gap: 6px;
    margin: 0;
    padding: 4px;
    list-style: none;
    border-radius: 999px;
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 92%, transparent);
    overflow-x: auto;
    max-width: 100%;
  }
  .cases a {
    display: inline-flex;
    align-items: center;
    min-height: 36px;
    padding: 0 14px;
    border-radius: 999px;
    white-space: nowrap;
    font-weight: 600;
    text-decoration: none;
    color: var(--ink-2);
    transition: background 0.3s var(--ease), color 0.3s;
  }
  .cases a.on {
    background: var(--ink);
    color: var(--bg);
  }
  /* The case and question rows can scroll sideways, which clips anything
     drawn outside them: the focus ring stays within their padding. */
  .cases a:focus-visible,
  .asks a:focus-visible {
    outline-offset: 1px;
  }
  .provenance {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    padding: 14px 18px;
    border-radius: var(--radius);
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 94%, transparent);
    font-size: 14.5px;
    line-height: 1.55;
    color: var(--ink-2);
    width: fit-content;
    max-width: 100%;
  }
  /* The note keeps a readable line length, and its box fits the note. */
  .provenance p {
    max-width: 70ch;
  }
  .provenance strong {
    color: var(--ink);
  }
  .seal {
    flex: none;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 14px;
    margin-top: 1px;
  }
  .ok .seal {
    background: var(--green-wash);
    color: var(--green-ink);
  }
  .unverified {
    border-color: color-mix(in oklab, var(--amber) 45%, var(--rule));
    background: color-mix(in oklab, var(--amber-wash) 55%, var(--surface));
  }
  .unverified .seal {
    background: var(--amber);
    color: var(--bg);
  }
  details summary {
    cursor: pointer;
    margin-top: 6px;
    font-weight: 560;
    color: var(--ink);
  }
  .cmd {
    display: block;
    margin-top: 8px;
    padding: 10px 12px;
    border-radius: var(--radius-s);
    background: var(--surface-2);
    border: 1px solid var(--rule-2);
    font: 500 12.5px/1.5 var(--font-mono);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .hint {
    font-size: 12.5px;
    color: var(--ink-3);
    margin-top: 6px;
  }
  .question {
    margin-top: 34px;
  }
  .question h1 {
    font-size: clamp(28px, 4vw, 46px);
    margin: 10px 0 12px;
    overflow-wrap: anywhere;
  }
  .asks {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 14px 0 10px;
    padding: 0;
    list-style: none;
  }
  .asks a {
    display: block;
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 80%, transparent);
    border-radius: 14px;
    padding: 10px 16px;
    font: 500 clamp(16px, 2vw, 20px) / 1.25 var(--font-display);
    font-variation-settings: "opsz" 60;
    text-decoration: none;
    color: var(--ink-2);
    transition: border-color 0.3s var(--ease), color 0.3s, background 0.3s, transform 0.35s var(--ease);
  }
  .asks a.on {
    border-color: var(--ink);
    color: var(--ink);
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .summary {
    color: var(--ink-2);
    max-width: 70ch;
  }
  .tokens {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    margin-top: 12px;
  }
  .tokens .k {
    font: 500 12px/1 var(--font-mono);
    color: var(--ink-3);
    margin-right: 4px;
  }
  .honest {
    margin-top: 12px;
    font-size: 14px;
    color: var(--ink-3);
    max-width: 64ch;
  }
  .another {
    margin-top: 10px;
    font-size: 14px;
    max-width: 80ch;
  }
  .ask-link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    font-weight: 600;
    color: var(--ink);
    text-decoration: underline;
    text-decoration-color: color-mix(in oklab, var(--green) 60%, transparent);
    text-underline-offset: 4px;
    text-decoration-thickness: 1.5px;
  }
  .ask-link span {
    transition: transform 0.3s var(--ease);
  }
  @media (hover: hover) {
    .ask-link:hover span {
      transform: translateX(4px);
    }
  }
  .empty.nomatch {
    justify-items: start;
    text-align: left;
    border-color: color-mix(in oklab, var(--amber) 45%, var(--rule));
  }
  .empty.nomatch strong {
    color: var(--ink);
  }
  .grid {
    display: grid;
    grid-template-columns: 280px minmax(0, 1fr) 300px;
    gap: 28px;
    margin-top: 34px;
    align-items: start;
  }
  /* The side panels stay in view while the cards scroll. Each fits between
     its sticky top and the page's bottom padding, so that at the end of the
     list it is not pushed up under the header. */
  .filters,
  .about {
    position: sticky;
    top: 92px;
    max-height: calc(100vh - 180px);
    overflow: auto;
    padding: 18px;
    border-radius: var(--radius);
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 94%, transparent);
    scrollbar-width: thin;
  }
  .block + .block {
    margin-top: 22px;
  }
  .block .eyebrow {
    margin-bottom: 10px;
  }
  .segmented {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: 4px;
    border-radius: 12px;
    background: var(--surface-2);
    border: 1px solid var(--rule-2);
  }
  .segmented button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 0;
    background: none;
    border-radius: 9px;
    padding: 7px 4px;
    font-size: 12.5px;
    color: var(--ink-2);
    transition: background 0.25s var(--ease), color 0.25s;
  }
  /* The chosen side: a ring in the quiet ink (at least 3:1 against the track
     in both themes) and heavier text, not only a lighter chip. */
  .segmented button.on {
    background: var(--raise);
    color: var(--ink);
    font-weight: 600;
    box-shadow:
      inset 0 0 0 1.5px var(--ink-3),
      var(--shadow);
  }
  /* Forced colours drop shadows: an outline marks the chosen side there. */
  @media (forced-colors: active) {
    .segmented button.on {
      outline: 2px solid CanvasText;
      outline-offset: -3px;
    }
  }
  .sources {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .sources li {
    padding: 7px 8px;
    border-radius: 9px;
    transition: background 0.2s;
  }
  .sources label {
    display: grid;
    grid-template-columns: auto auto 1fr auto;
    gap: 8px;
    align-items: center;
    cursor: pointer;
    font-size: 13.5px;
  }
  .sources li.zero label {
    cursor: default;
    color: var(--ink-3);
  }
  .sources input {
    accent-color: var(--ink);
    margin: 0;
  }
  .count {
    font: 600 13px/1 var(--font-mono);
  }
  .count small {
    font-weight: 400;
    color: var(--ink-3);
  }
  .state {
    display: block;
    margin: 2px 0 0 44px;
    font: 500 11px/1.4 var(--font-mono);
    color: var(--ink-3);
  }
  .cards {
    display: grid;
    gap: 16px;
    min-width: 0;
  }
  .list {
    display: grid;
    gap: 16px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .fold > summary {
    margin-top: 0;
  }
  .fold[open] > summary {
    margin-bottom: 14px;
  }
  .cards-head {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }
  .cards-head h2 {
    font-size: 26px;
  }
  .cards-head .count {
    color: var(--ink-3);
    font-weight: 500;
    margin-left: auto;
  }
  .unverified-chip {
    font: 600 11px/1 var(--font-mono);
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--amber);
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid color-mix(in oklab, var(--amber) 45%, transparent);
    background: color-mix(in oklab, var(--amber-wash) 70%, transparent);
  }
  .empty {
    padding: 40px 24px;
    text-align: center;
    border: 1px dashed var(--rule);
    border-radius: var(--radius);
    display: grid;
    gap: 14px;
    justify-items: center;
    color: var(--ink-2);
  }
  @media (max-width: 1180px) {
    .grid {
      grid-template-columns: 260px minmax(0, 1fr);
    }
    .about {
      grid-column: 1 / -1;
      position: static;
      max-height: none;
    }
  }
  @media (max-width: 820px) {
    .workspace {
      padding-top: 84px;
    }
    .top {
      gap: 10px 14px;
    }
    .cases a {
      min-height: 32px;
      padding: 0 11px;
      font-size: 14px;
    }
    .provenance {
      padding: 12px 14px;
      font-size: 13.5px;
    }
    .question {
      margin-top: 24px;
    }
    /* The questions scroll sideways in one row, the next one showing at the
       edge, so that the cards start sooner. */
    .asks {
      flex-wrap: nowrap;
      overflow-x: auto;
      margin: 10px calc(-1 * var(--gutter)) 10px;
      padding: 4px var(--gutter) 6px;
      scroll-padding-inline: var(--gutter);
      scroll-snap-type: x proximity;
      scrollbar-width: none;
    }
    .asks::-webkit-scrollbar {
      display: none;
    }
    .asks li {
      flex: none;
      max-width: 80%;
      scroll-snap-align: start;
    }
    .summary {
      font-size: 14.5px;
    }
    .grid {
      grid-template-columns: 1fr;
      gap: 18px;
      margin-top: 22px;
    }
    .filters {
      position: static;
      max-height: none;
    }
  }
</style>
