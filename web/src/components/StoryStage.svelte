<script lang="ts">
  // How a view is made, in four steps that follow the scroll position, so
  // scrolling back up plays them backwards. The picture is drawn only from
  // what the first demo view of synthetic case A establishes: its listed
  // failed-log cards, their original line numbers and ranks, and the omitted
  // ranges next to them. Nothing else about that log is drawn.
  import { DEMO_CASES } from "../lib/demo.ts";
  import { motion, progress } from "../lib/motion.svelte.ts";
  import EvidenceCard from "./EvidenceCard.svelte";

  const view = DEMO_CASES[0].views[0];
  const listed = view.cards.filter((c) => c.source === "failed.job_log");
  const top = listed[0];

  interface Passage {
    start: number;
    end: number;
    rank: number;
    score: number;
  }
  interface Gap {
    start: number;
    end: number;
    reason: string;
  }
  const passages: Passage[] = listed.map((c) => ({ start: c.span.start, end: c.span.end, rank: c.rank, score: c.score })).sort((x, y) => x.start - y.start);
  const gaps: Gap[] = [];
  for (const c of listed) {
    const b = c.coverage.before, a = c.coverage.after;
    if (b?.state === "omitted" && b.lines) gaps.push({ start: c.span.start - b.lines, end: c.span.start - 1, reason: b.reason ?? "" });
    if (a?.state === "omitted" && a.lines) gaps.push({ start: c.span.end + 1, end: c.span.end + a.lines, reason: a.reason ?? "" });
  }
  const seen = new Set<string>();
  const shownGaps = gaps.filter((g) => !seen.has(`${g.start}-${g.end}`) && seen.add(`${g.start}-${g.end}`));
  const lo = Math.min(...passages.map((x) => x.start), ...shownGaps.map((g) => g.start));
  const hi = Math.max(...passages.map((x) => x.end), ...shownGaps.map((g) => g.end));
  const ranked = [...passages].sort((x, y) => x.rank - y.rank);
  const maxScore = view.cards[0].score;

  const ROW = 10.5;
  const DX = 270;
  // Rank labels and score bars sit right of the longest drawn row.
  const LABEL = 236;
  const y = (n: number) => 34 + (n - lo) * ROW;
  // A stable, well-mixed width for each drawn line, from its number, so that
  // neighbouring lines do not form a ramp.
  function mix(n: number) {
    let t = (n + 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }
  const width = (n: number) => 60 + mix(n) * 120;
  // The ranked stack: each passage below the one before, never overlapping.
  const slots = new Map<number, number>();
  let at = 34;
  for (const x of ranked) {
    slots.set(x.start, at);
    at += (x.end - x.start + 1) * ROW + 20;
  }
  const height = Math.max(y(hi) + 40, at + 20);

  let p = $state(0);
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const ease = (v: number) => 1 - Math.pow(1 - v, 3);
  const still = $derived(motion.still);
  const a = $derived(still ? 1 : ease(clamp(p / 0.22)));
  const b = $derived(still ? 1 : ease(clamp((p - 0.25) / 0.22)));
  const c = $derived(still ? 1 : ease(clamp((p - 0.5) / 0.22)));
  const d = $derived(still ? 1 : ease(clamp((p - 0.75) / 0.2)));
  // How much the last step dims the picture behind its card. When still, the
  // picture and the card are shown one after the other, undimmed.
  const dim = $derived(still ? 0 : d);
  const step = $derived(still ? 3 : Math.min(3, Math.floor(p * 4)));

  // Step 3 moves each passage into the ranked column: it slides right at its
  // own height, then moves to its slot. The first-ranked passage is in place
  // before the others start, so in this view its long move, from the end of
  // the log up to the top slot, crosses an empty column. The others move
  // nearly together and only a little up or down, so they keep apart.
  function moved(x: Passage) {
    const i = ranked.indexOf(x);
    const n = ranked.length;
    const start = i === 0 ? 0 : 0.45 + (i - 1) * 0.02;
    const length = i === 0 ? 0.5 : 0.55 - Math.max(0, n - 2) * 0.02;
    const t = clamp((c - start) / length);
    return { x: ease(clamp(t / 0.5)), y: ease(clamp((t - 0.45) / 0.55)) };
  }

  // On narrow screens the picture is small, so its labels are set larger in
  // the CSS. The gap label's backing grows to hold them, and the rank label,
  // score bar and line number sit lower, so that each larger label stays
  // inside its own passage.
  const narrowQuery = typeof matchMedia === "function" ? matchMedia("(max-width: 900px)") : null;
  let narrow = $state(narrowQuery?.matches ?? false);
  $effect(() => {
    if (!narrowQuery) return;
    const on = () => (narrow = narrowQuery.matches);
    narrowQuery.addEventListener("change", on);
    return () => narrowQuery.removeEventListener("change", on);
  });
  const geo = $derived(
    narrow
      ? { x: 48, w: 204, h: 52, text: 56, label: 31, sub: 50, rank: 15, score: 21, line: 10 }
      : { x: 52, w: 188, h: 40, text: 62, label: 26, sub: 41, rank: 9, score: 16, line: 5 },
  );

  // The final card fades out at the bottom only when its frame cuts it off.
  let clipped = $state(false);
  function clip(node: HTMLElement) {
    const check = () => (clipped = node.scrollHeight > node.clientHeight + 1);
    const observer = new ResizeObserver(check);
    observer.observe(node);
    Array.from(node.children).forEach((child) => observer.observe(child));
    check();
    return { destroy: () => observer.disconnect() };
  }

  const steps = [
    { h: "Only what the bundle kept", t: "The failed job's log, as the collector kept it: selected, cleaned and redacted lines with their original numbers. Lines it left out are a gap with a size and a reason, never a guess." },
    { h: "Passages never cross a gap", t: "Kept lines are cut into passages of up to eight. A passage stops at every omitted or withheld line, so no card stitches text across one." },
    { h: "Ranked by shared words", t: "BM25 ranks passages by the question's words, weighted by how rare they are. A high score means shared words. It is not a probability, and not a cause." },
    { h: "Every card cites its lines", t: "Each card names its side, its source and its original line span, and says what lies next to it: the start of the log, more lines, or a gap and its size." },
  ];
</script>

<section id="how" class="story" class:still data-place="start" use:progress={{ mode: "sticky", onchange: (v) => (p = v) }}>
  <div class="pin">
    <div class="wrap stage">
      <div class="text">
        <p class="eyebrow on-field">How a view is made</p>
        <h2>From a log to cited evidence</h2>
        <ol class="steps on-field" role="list">
          {#each steps as s, i (i)}
            <li class:on={!still && step === i} class:done={!still && step > i}>
              <span class="num">{i + 1}</span>
              <div>
                <h3>{s.h}</h3>
                <p>{s.t}</p>
              </div>
            </li>
          {/each}
        </ol>
        <div class="rail" aria-hidden="true"><span style:transform="scaleX({still ? 1 : p})"></span></div>
      </div>

      <figure class="visual">
        <svg viewBox="0 0 600 {height}" preserveAspectRatio="xMidYMin meet" aria-hidden="true">
          <defs>
            <pattern id="hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="2.4" height="7" fill="var(--amber)" opacity="0.55" />
            </pattern>
          </defs>
          {#each shownGaps as g (g.start)}
            <g class="gap" style:opacity={a * (1 - dim * 0.92)}>
              <rect x="40" y={y(g.start) - 3} width="220" height={y(g.end) - y(g.start) + 8} rx="6" fill="url(#hatch)" />
              <rect x="40" y={y(g.start) - 3} width="220" height={y(g.end) - y(g.start) + 8} rx="6" fill="none" stroke="var(--amber)" stroke-dasharray="4 4" />
              <rect x={geo.x} y={y(g.start) + 9} width={geo.w} height={geo.h} rx="6" class="gapback" />
              <text x={geo.text} y={y(g.start) + geo.label} class="gaplabel">{g.end - g.start + 1} lines omitted</text>
              <text x={geo.text} y={y(g.start) + geo.sub} class="gapsub">{g.reason.replaceAll("_", " ")}</text>
            </g>
          {/each}
          {#each passages as x (x.start)}
            {@const m = moved(x)}
            {@const dy = (slots.get(x.start) ?? y(x.start)) - y(x.start)}
            <g class="passage" class:top={x.rank === top?.rank} transform="translate({DX * m.x} {dy * m.y})" style:opacity={1 - dim * 0.92}>
              <path class="bracket" d="M 34 {y(x.start) - 2} h -6 v {y(x.end) - y(x.start) + 6} h 6" style:opacity={b} />
              {#each Array.from({ length: x.end - x.start + 1 }, (_, k) => x.start + k) as n (n)}
                <rect x="44" y={y(n)} height="4.5" rx="2.25" width={width(n) * Math.min(1, Math.max(0, a * 1.6 - ((n - lo) / (hi - lo + 1)) * 0.6))} class="row" class:glint={c > 0} />
              {/each}
              <g style:opacity={c}>
                <text x={LABEL} y={y(x.start) + geo.rank} class="ranknum">#{x.rank}</text>
                <rect x={LABEL} y={y(x.start) + geo.score} width={(x.score / maxScore) * 60} height="3" rx="1.5" class="score" />
              </g>
              <text x="22" y={y(x.start) + geo.line} class="lineno" style:opacity={b * (1 - c)}>{x.start}</text>
            </g>
          {/each}
        </svg>
        {#if top}
          <div class="final" class:clipped use:clip style:opacity={d} style:transform="translateY({(1 - d) * 28}px) scale({0.96 + 0.04 * d})" style:pointer-events={d > 0.5 ? "auto" : "none"}>
            <EvidenceCard card={top} max={maxScore} />
          </div>
        {/if}
        <figcaption class="on-field" class:hidden={!still && d > 0.4}>Drawn from this view's listed failed-log cards and the gaps next to them.</figcaption>
      </figure>
    </div>
  </div>
</section>

<style>
  .story {
    position: relative;
    z-index: 1;
    height: 420vh;
  }
  .pin {
    position: sticky;
    top: 0;
    height: 100vh;
    height: 100svh;
    display: flex;
    align-items: center;
    overflow: hidden;
  }
  .stage {
    display: grid;
    grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
    gap: clamp(20px, 4vw, 64px);
    align-items: center;
  }
  h2 {
    font-size: clamp(34px, 4.4vw, 60px);
    margin: 14px 0 26px;
  }
  .steps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .steps li {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 14px;
    padding: 12px 14px;
    border-radius: var(--radius);
    transition: background 0.45s var(--ease), transform 0.45s var(--ease), box-shadow 0.45s var(--ease);
  }
  /* Inactive steps sit on the live background, so they keep the secondary
     ink (measured: the quiet ink fell under 4.5:1 there beneath the
     pointer's lens). The current step stands out by its card and heading. */
  .steps li h3,
  .steps li p {
    color: var(--ink-2);
    transition: color 0.45s var(--ease);
  }
  /* The current step has its own surface, so no halo. */
  .steps li.on {
    text-shadow: none;
    background: color-mix(in oklab, var(--surface) 80%, transparent);
    box-shadow: var(--shadow);
    transform: translateX(6px);
  }
  .steps li.on h3 {
    color: var(--ink);
  }
  .steps li.on p {
    color: var(--ink-2);
  }
  .num {
    font: 600 22px/1.1 var(--font-display);
    color: var(--ink-3);
    width: 1.2ch;
  }
  .on .num {
    color: var(--green);
  }
  h3 {
    font-size: 21px;
    margin-bottom: 4px;
  }
  .steps p {
    font-size: 15px;
    line-height: 1.5;
  }
  .rail {
    margin-top: 18px;
    height: 3px;
    border-radius: 3px;
    background: var(--rule-2);
    overflow: hidden;
  }
  .rail span {
    display: block;
    height: 100%;
    background: linear-gradient(90deg, var(--coral), var(--green));
    transform-origin: left;
  }
  .visual {
    position: relative;
    margin: 0;
    height: min(76vh, 720px);
  }
  svg {
    width: 100%;
    height: calc(100% - 28px);
    overflow: visible;
  }
  figcaption {
    font-size: 12.5px;
    color: var(--ink-3);
    transition: opacity 0.3s var(--ease);
  }
  figcaption.hidden {
    opacity: 0;
  }
  .row {
    fill: var(--ink-3);
    opacity: 0.5;
  }
  .row.glint {
    fill: var(--coral);
    opacity: 0.8;
  }
  .bracket {
    fill: none;
    stroke: var(--ink-2);
    stroke-width: 1.3;
  }
  .lineno {
    font: 500 9px var(--font-mono);
    fill: var(--ink-3);
    text-anchor: end;
  }
  .ranknum {
    font: 600 13px var(--font-display);
    fill: var(--ink);
  }
  .score {
    fill: var(--coral);
  }
  .gapback {
    fill: var(--bg);
    opacity: 0.92;
  }
  .gaplabel {
    font: 500 13px var(--font-mono);
    fill: var(--amber);
  }
  .gapsub {
    font: 500 11px var(--font-mono);
    fill: var(--amber);
  }
  /* The final card fits in the picture. One longer than its frame fades out
     at the bottom rather than running past the pinned frame. */
  .final {
    position: absolute;
    left: 6%;
    right: 0;
    top: 10%;
    max-height: 88%;
    overflow: hidden;
    will-change: transform, opacity;
  }
  .final.clipped {
    -webkit-mask-image: linear-gradient(180deg, #000 80%, transparent);
    mask-image: linear-gradient(180deg, #000 80%, transparent);
  }
  .final :global(.card) {
    background: var(--surface);
  }
  /* Still (reduced motion, or paused): no pinning; every step shown, settled.
     Two classes, so that no width's scroll length (.story below) outranks it
     and leaves a blank section. */
  .story.still {
    height: auto;
  }
  .still .pin {
    position: relative;
    height: auto;
    padding: 80px 0;
    overflow: visible;
  }
  .still .steps li {
    transform: none;
  }
  .still .steps li h3 {
    color: var(--ink);
  }
  .still .steps li p {
    color: var(--ink-2);
  }
  .still .visual {
    height: auto;
  }
  .still svg {
    height: auto;
    max-height: 460px;
  }
  .still .final {
    position: relative;
    left: 0;
    top: 0;
    max-height: none;
    margin-top: 18px;
    -webkit-mask-image: none;
    mask-image: none;
  }
  @media (max-width: 900px) {
    .story {
      height: 380vh;
    }
    .stage {
      grid-template-columns: 1fr;
      align-content: start;
      gap: 4px;
      padding-top: 78px;
    }
    h2 {
      margin: 6px 0 10px;
      font-size: 30px;
    }
    /* One step at a time on a phone, cross-faded in one cell, so the text
       does not jump between steps of different lengths. */
    .steps {
      grid-template-areas: "step";
    }
    .steps li {
      grid-area: step;
      opacity: 0;
      padding: 10px 12px;
      transition: opacity 0.4s var(--ease);
    }
    .steps li.on {
      opacity: 1;
      transform: none;
    }
    /* Still on a phone: the pin's own padding replaces the room the pinned
       stage keeps for the header. */
    .still .stage {
      padding-top: 0;
    }
    .still .pin {
      padding: 64px 0 48px;
    }
    .still .steps {
      grid-template-areas: none;
    }
    .still .steps li {
      grid-area: auto;
      opacity: 1;
    }
    .visual {
      height: 50svh;
    }
    .final {
      left: 0;
      top: 0;
      max-height: 100%;
    }
    .gaplabel {
      font-size: 19px;
    }
    .gapsub {
      font-size: 15px;
    }
    .ranknum {
      font-size: 20px;
    }
    .lineno {
      font-size: 14px;
    }
  }
</style>
