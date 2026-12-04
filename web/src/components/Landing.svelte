<script lang="ts">
  // The overview: what Aftergreen does, shown on the synthetic demo, and
  // what this prototype will not do. Every scroll effect reads a position,
  // so it reverses on the way back up.
  import { DEMO_CASES } from "../lib/demo.ts";
  import { magnet, progress, tilt } from "../lib/motion.svelte.ts";
  import { sideLabel, sourceLabel } from "../lib/labels.ts";
  import LineText from "./LineText.svelte";
  import StoryStage from "./StoryStage.svelte";

  let { onopendemo, onopen }: { onopendemo: () => void; onopen: () => void } = $props();

  const heroView = DEMO_CASES[0].views[0];
  const heroCards = heroView.cards.slice(0, 3);
  const max = heroView.cards[0].score;

  const limits = [
    { h: "It does not diagnose", t: "Cards are ranked evidence for a question. Nothing here names a cause." },
    { h: "Scores are relevance", t: "BM25 counts shared words, rarer ones more; function words such as “the” count too. A score is not a probability." },
    { h: "Gaps stay gaps", t: "Omitted and withheld lines are never shown or filled in, and no passage crosses one." },
    { h: "Run-head is not checkout", t: "Source files read at a run's head commit do not prove what its job used." },
    { h: "The baseline is provisional", t: "Cards from both runs sit side by side. That does not make the runs comparable." },
    { h: "Imported views are unverified", t: "This page checks a file's shape. Only the Go command checks it against its inputs." },
    { h: "The page's code sends nothing you open or ask", t: "Its code does not upload, store or send it. Its host sees which of its files are fetched, and when. Reloading forgets it. The browser and its extensions are outside its control." },
    { h: "New questions are ranked, not answered", t: "The Go retriever, compiled to WebAssembly, ranks passages for your words in this tab. It returns cited passages, never an answer." },
  ];
</script>

<section class="hero" use:progress>
  <div class="wrap hero-grid">
    <div class="copy">
      <p class="eyebrow on-field">Prototype · synthetic demo</p>
      <h1>
        <span class="l l1">What changed</span>
        <span class="l l2">since the last</span>
        <span class="l l3"><em>green</em> run?</span>
      </h1>
      <p class="lede on-field">
        Aftergreen sets a failed GitHub Actions job beside a passing run that you pinned as its baseline, and ranks the evidence for one question. Every card cites
        its original lines, and says what it cannot see.
      </p>
      <div class="ctas">
        <button class="btn btn-primary" use:magnet onclick={onopendemo}>Open the synthetic demo <span class="arrow" aria-hidden="true">→</span></button>
        <button class="btn btn-quiet" use:magnet onclick={onopen}>Open a saved view</button>
      </div>
      <a class="ask-link on-field" href="#ask">Ask a new question, ranked in this tab <span aria-hidden="true">→</span></a>
      <p class="fine on-field">It runs in this tab and loads only the page's own files. The page's code does not upload, store or send what you open or type.</p>
    </div>

    <div class="stack" use:tilt aria-label="Three cards from the synthetic demo">
      {#each heroCards as card, i (card.rank)}
        <article class="mini side-{card.side}" style:--i={i}>
          <header>
            <span class="side-dot"></span>
            <strong>{sideLabel(card.side)}</strong>
            <span class="muted">{sourceLabel(card)} · lines {card.span.start}–{card.span.end}</span>
            <span class="bar" style:--share={card.score / max}><span></span></span>
          </header>
          {#if card.lines}
            <ol>
              {#each card.lines.slice(0, 5) as line (line.n)}
                <li><span class="n">{line.n}</span><code><LineText text={line.text} terms={card.matched_terms} log={true} /></code></li>
              {/each}
            </ol>
          {/if}
        </article>
      {/each}
      <div class="glare" aria-hidden="true"></div>
    </div>
  </div>
  <div class="cue on-field" aria-hidden="true"><span></span>scroll</div>
</section>

<StoryStage />

<section id="sides" class="sides" use:progress>
  <div class="wrap">
    <p class="eyebrow on-field">Two sides, one ledger</p>
    <h2>Failed and passing, <em>side by side</em>, never blended.</h2>
    <div class="trio">
      <article class="tile from-left side-failed">
        <span class="side-dot"></span>
        <h3>The failed run</h3>
        <p>A bundle of the failed job's log as the collector kept it: selected, cleaned and redacted lines, each with its original number.</p>
        <code>aftergreen.bundle.v1</code>
      </article>
      <article class="tile from-below">
        <span class="side-dot amber"></span>
        <h3>Source context</h3>
        <p>The workflow, package.json and package-lock.json at each run's head commit. Context to investigate, not proof of what a job checked out.</p>
        <code>aftergreen.source-context.v0</code>
      </article>
      <article class="tile from-right side-baseline">
        <span class="side-dot"></span>
        <h3>The baseline</h3>
        <p>A passing run that you pinned, captured as a provisional success artifact. Matching names do not make the two runs comparable.</p>
        <code>aftergreen.success.v0</code>
      </article>
    </div>
  </div>
</section>

<section id="limits" class="limits" use:progress>
  <div class="wrap">
    <p class="eyebrow on-field">Boundaries</p>
    <h2>What this prototype will not tell you</h2>
    <ul role="list">
      {#each limits as l, i (l.h)}
        <li style:--i={i}>
          <div class="inner">
            <h3>{l.h}</h3>
            <p>{l.t}</p>
          </div>
        </li>
      {/each}
    </ul>
  </div>
</section>

<section class="closing" use:progress>
  <div class="wrap closing-grid">
    <div>
      <h2>Read the demo, then bring a view of your own.</h2>
      <p>Views come from the Go retriever. Rank a new question here, in this tab, from a bundle, its baseline and a supplement, or from the synthetic example. Or make a view with the Go command and open the file here: it is marked unverified, because only the Go command can check a view against its inputs.</p>
    </div>
    <div class="closing-actions">
      <button class="btn btn-primary" use:magnet onclick={onopendemo}>Open the synthetic demo <span class="arrow" aria-hidden="true">→</span></button>
      <button class="btn btn-quiet" use:magnet onclick={onopen}>Open a saved view</button>
      <a class="btn btn-quiet" use:magnet href="#ask">Ask a new question</a>
      <code class="cmd">(cd collector && go run ./cmd/aftergreen-retrieve -q "QUESTION" -schema aftergreen.retrieval.v1 -out ../imports/retrieval/NAME.json FAILED_BUNDLE BASELINE SUPPLEMENT)</code>
    </div>
  </div>
  <footer class="wrap foot on-field">
    <span>Aftergreen · prototype · ships synthetic demo data only</span>
    <span>Fraunces and IBM Plex, SIL Open Font License</span>
  </footer>
</section>

<style>
  section {
    position: relative;
    z-index: 1;
  }
  /* Hero. --p runs from 0.5 at the top of the page to 1 as the hero leaves;
     --q is that stretch as 0 to 1. */
  .hero {
    --q: clamp(0, calc((var(--p, 0.5) - 0.5) * 2.2), 1);
    overflow-x: clip;
    min-height: 100vh;
    min-height: 100svh;
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: 120px 0 80px;
  }
  .hero-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
    gap: clamp(28px, 5vw, 80px);
    align-items: center;
  }
  .copy .eyebrow {
    margin-bottom: 22px;
  }
  h1 {
    font-size: clamp(46px, 7.2vw, 112px);
    font-variation-settings: "opsz" 144, "SOFT" 30, "WONK" 1;
    line-height: 0.96;
    letter-spacing: -0.035em;
  }
  h1 .l {
    display: block;
    transform: translateY(calc(var(--q) * -38px * var(--k, 1))) translateX(calc(var(--q) * -14px * var(--k, 1)));
    opacity: calc(1 - var(--q) * 0.55 * var(--k, 1));
    will-change: transform;
  }
  .l1 {
    --k: 1;
  }
  .l2 {
    --k: 1.6;
    color: var(--ink-2);
  }
  .l3 {
    --k: 2.2;
  }
  h1 em {
    font-style: italic;
    color: var(--green);
    font-variation-settings: "opsz" 144, "SOFT" 100, "WONK" 1;
  }
  .lede {
    margin-top: 28px;
    font-size: clamp(17px, 1.5vw, 20px);
    color: var(--ink-2);
    max-width: 52ch;
    transform: translateY(calc(var(--q) * -18px));
    opacity: calc(1 - var(--q) * 0.7);
  }
  .ctas {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    margin-top: 32px;
  }
  .ask-link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-top: 18px;
    min-height: 32px;
    font-weight: 600;
    font-size: 15px;
    color: var(--ink);
    text-decoration: underline;
    text-decoration-color: color-mix(in oklab, var(--green) 60%, transparent);
    text-decoration-thickness: 1.5px;
    text-underline-offset: 4px;
    transform: translateY(calc(var(--q) * -18px));
    opacity: calc(1 - var(--q) * 0.7);
  }
  .ask-link span {
    transition: transform 0.3s var(--ease);
  }
  @media (hover: hover) {
    .ask-link:hover span {
      transform: translateX(4px);
    }
  }
  .fine {
    margin-top: 12px;
    font-size: 13.5px;
    color: var(--ink-3);
  }
  /* The stack turns toward the pointer (eased); its cards follow the scroll
     (not eased), so that each motion keeps its own timing. */
  .stack {
    --rx: 0deg;
    --ry: 0deg;
    --gx: 50%;
    --gy: 50%;
    position: relative;
    height: clamp(360px, 44vw, 520px);
    transform-style: preserve-3d;
    transform: perspective(1400px) rotateX(var(--rx)) rotateY(var(--ry));
    transition: transform 0.6s var(--ease);
  }
  .mini {
    --i: 0;
    position: absolute;
    left: calc(var(--i) * 7%);
    right: calc((2 - var(--i)) * 7%);
    top: calc(var(--i) * 22%);
    background: color-mix(in oklab, var(--surface) 96%, transparent);
    border: 1px solid var(--rule);
    border-radius: var(--radius);
    box-shadow: var(--shadow-lift);
    overflow: hidden;
    transform: translate3d(calc(var(--q) * (var(--i) - 1) * 70px), calc(var(--q) * (var(--i) * -40px - 20px)), calc(var(--i) * 30px))
      rotate(calc(var(--q) * (var(--i) - 1) * 5deg));
  }
  .mini::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 3px;
    background: var(--ink-3);
  }
  .mini.side-failed::before {
    background: var(--coral);
  }
  .mini.side-baseline::before {
    background: var(--green);
  }
  .mini header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: 12px 14px 8px 16px;
    font-size: 13px;
  }
  .muted {
    color: var(--ink-3);
    font: 500 12px var(--font-mono);
  }
  .mini .bar {
    margin-left: auto;
    width: 70px;
    height: 4px;
    border-radius: 4px;
    background: var(--rule-2);
    overflow: hidden;
  }
  .mini .bar span {
    display: block;
    height: 100%;
    width: calc(var(--share) * 100%);
    background: currentColor;
  }
  .mini.side-failed .bar {
    color: var(--coral);
  }
  .mini.side-baseline .bar {
    color: var(--green);
  }
  .mini ol {
    list-style: none;
    margin: 0;
    padding: 0 14px 14px 12px;
    font: 400 12px/1.6 var(--font-mono);
    -webkit-mask-image: linear-gradient(180deg, #000 70%, transparent);
    mask-image: linear-gradient(180deg, #000 70%, transparent);
  }
  .mini li {
    display: grid;
    grid-template-columns: 3ch 1fr;
    gap: 10px;
    white-space: nowrap;
    overflow: hidden;
  }
  .mini li code {
    font: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* The previews show each line's message; the cards in the demo keep the
     whole line, timestamp included. */
  .mini li :global(.time) {
    display: none;
  }
  .mini .n {
    color: var(--ink-3);
    text-align: right;
  }
  .glare {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: radial-gradient(40% 35% at var(--gx) var(--gy), color-mix(in oklab, var(--green) 14%, transparent), transparent 70%);
    mix-blend-mode: soft-light;
  }
  .cue {
    position: absolute;
    left: 50%;
    bottom: 26px;
    display: grid;
    justify-items: center;
    gap: 8px;
    font: 500 11px/1 var(--font-mono);
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: var(--ink-3);
    transform: translateX(-50%);
    opacity: calc(1 - var(--q) * 3);
  }
  .cue span {
    width: 1px;
    height: 36px;
    background: linear-gradient(180deg, transparent, var(--ink-3));
    animation: cue 2.2s var(--ease) infinite;
    transform-origin: top;
  }
  @keyframes cue {
    0% {
      transform: scaleY(0);
    }
    50% {
      transform: scaleY(1);
    }
    100% {
      transform: scaleY(1);
      opacity: 0;
    }
  }
  /* Two sides: the tiles arrive from their sides as the section comes in,
     and leave the same way on the way back up. */
  .sides {
    --q: clamp(0, calc((var(--p, 0) - 0.12) * 3.2), 1);
    padding: 18vh 0 12vh;
    overflow-x: clip;
  }
  h2 {
    font-size: clamp(34px, 4.8vw, 64px);
    margin: 12px 0 0;
    max-width: 18ch;
  }
  h2 em {
    font-style: italic;
    color: var(--green);
  }
  .trio {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 18px;
    margin-top: 48px;
  }
  .tile {
    padding: 24px;
    border-radius: var(--radius);
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 95%, transparent);
    box-shadow: var(--shadow);
    opacity: var(--q);
    transition: box-shadow 0.4s var(--ease), border-color 0.3s;
  }
  @media (hover: hover) {
    .tile:hover {
      box-shadow: var(--shadow-lift);
      border-color: var(--ink-3);
    }
    .limits li:hover {
      background: var(--surface);
    }
  }
  .from-left {
    transform: translateX(calc((1 - var(--q)) * -90px)) rotate(calc((1 - var(--q)) * -3deg));
  }
  .from-right {
    transform: translateX(calc((1 - var(--q)) * 90px)) rotate(calc((1 - var(--q)) * 3deg));
  }
  .from-below {
    transform: translateY(calc((1 - var(--q)) * 70px));
  }
  .tile .side-dot {
    width: 11px;
    height: 11px;
  }
  .side-dot.amber {
    background: var(--amber);
  }
  .tile h3 {
    font-size: 24px;
    margin: 14px 0 8px;
  }
  .tile p {
    color: var(--ink-2);
    font-size: 15.5px;
  }
  .tile code {
    display: inline-block;
    margin-top: 14px;
    font-size: 12px;
    color: var(--ink-3);
  }
  /* Boundaries: each item settles in turn with the scroll position. */
  .limits {
    padding: 12vh 0 14vh;
  }
  .limits ul {
    list-style: none;
    margin: 40px 0 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1px;
    background: var(--rule);
    border: 1px solid var(--rule);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .limits li {
    --r: clamp(0, calc((var(--p, 0) - 0.16 - var(--i) * 0.035) * 6), 1);
    padding: 24px 22px 28px;
    background: color-mix(in oklab, var(--surface) 92%, var(--bg));
    transition: background 0.3s var(--ease);
  }
  .limits .inner {
    opacity: calc(0.15 + var(--r) * 0.85);
    transform: translateY(calc((1 - var(--r)) * 22px));
  }
  .limits h3 {
    font-size: 20px;
    margin-bottom: 8px;
  }
  .limits .inner p {
    font-size: 14.5px;
    color: var(--ink-2);
  }
  .closing {
    padding: 10vh 0 40px;
  }
  .closing-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 40px;
    align-items: end;
    padding: clamp(28px, 4vw, 56px);
    border-radius: calc(var(--radius) * 1.6);
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 95%, transparent);
    box-shadow: var(--shadow-lift);
  }
  .closing h2 {
    max-width: 16ch;
  }
  .closing p {
    margin-top: 16px;
    color: var(--ink-2);
    max-width: 52ch;
  }
  .closing-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
  }
  .cmd {
    flex-basis: 100%;
    padding: 12px 14px;
    border-radius: var(--radius-s);
    background: var(--surface-2);
    border: 1px solid var(--rule-2);
    font: 500 12px/1.55 var(--font-mono);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .foot {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    margin-top: 40px;
    font-size: 13px;
    color: var(--ink-3);
  }
  @media (max-width: 980px) {
    .hero-grid,
    .closing-grid {
      grid-template-columns: 1fr;
    }
    .stack {
      height: 380px;
    }
    .trio {
      grid-template-columns: 1fr;
    }
    .limits ul {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 560px) {
    .hero {
      padding-top: 104px;
    }
    .stack {
      height: 330px;
    }
    .mini {
      left: calc(var(--i) * 4%);
      right: calc((2 - var(--i)) * 4%);
    }
    .limits ul {
      grid-template-columns: 1fr;
    }
    .cue {
      display: none;
    }
  }
  /* Still (reduced motion, or paused): everything settled, nothing moves
     with the scroll. */
  :global(:root[data-motion="still"]) .hero {
    --q: 0;
  }
  :global(:root[data-motion="still"]) .sides {
    --q: 1;
  }
  :global(:root[data-motion="still"]) .limits li {
    --r: 1;
  }
  :global(:root[data-motion="still"]) .stack {
    transform: none;
  }
  :global(:root[data-motion="still"]) .cue span {
    animation: none;
  }
</style>
