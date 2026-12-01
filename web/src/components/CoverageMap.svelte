<script lang="ts">
  // A ruler per source: the listed cards' spans and the omitted or withheld
  // lines next to them, which is all a view says about its lines. The ruler
  // is a drawing to scale over the lines the view describes for that source
  // (a part under 0.8% of it is widened to that), so a one-line card beside
  // a long gap stays thin there. Under it, the
  // same parts in line order and in words: a button for each card, large
  // enough to tap and reachable by keyboard, and each gap with its lines,
  // its size and its reason.
  import type { Card } from "../lib/view.ts";
  import { lanes, place } from "../lib/coverage.ts";

  let { cards, active = null, onpick }: { cards: Card[]; active?: number | null; onpick: (rank: number | null, scroll: boolean) => void } = $props();

  const ls = $derived(lanes(cards));
  const id = (i: number) => `map-lane-${i}`;
  const short = (start: number, end: number) => (start === end ? `${start}` : `${start}–${end}`);
  // A touch ends with the pointer leaving, which would clear the highlight
  // the tap just set; only a mouse hovers.
  const hover = (e: PointerEvent, rank: number | null) => {
    if (e.pointerType === "mouse") onpick(rank, false);
  };
</script>

<div class="map">
  {#each ls as lane, i (lane.key)}
    <div class="lane side-{lane.side}">
      <p class="label" id={id(i)}><span class="side-dot" aria-hidden="true"></span>{lane.label}</p>
      <div class="track" aria-hidden="true">
        {#each lane.parts as p (p.kind + p.start + "-" + p.end)}
          {@const at = place(lane, p)}
          <span class="mark {p.kind}" class:on={p.kind === "card" && active === p.rank} style:left="{at.left}%" style:width="{at.width}%"></span>
        {/each}
      </div>
      <div class="ends" aria-hidden="true">
        <span>{lane.first ? "line 1, start" : `line ${lane.lo}`}</span>
        <span>{lane.last ? `line ${lane.hi}, end` : `line ${lane.hi}`}</span>
      </div>
      <ol class="parts" role="list" aria-labelledby={id(i)}>
        {#each lane.parts as p (p.kind + p.start + "-" + p.end)}
          {#if p.kind === "card" && p.rank !== undefined}
            {@const rank = p.rank}
            <li class="part">
              <button
                class="go"
                class:on={active === rank}
                onpointerenter={(e) => hover(e, rank)}
                onpointerleave={(e) => hover(e, null)}
                onfocus={() => onpick(rank, false)}
                onblur={() => active === rank && onpick(null, false)}
                onclick={() => onpick(rank, true)}
              >
                <span class="rk"><span class="visually-hidden">{"Card "}</span>{rank}</span><span class="ln"><span class="visually-hidden">{`, ${p.start === p.end ? "line" : "lines"} `}</span>{short(p.start, p.end)}</span>
              </button>
            </li>
          {:else}
            <li class="part gap"><span class="glyph" aria-hidden="true"></span><span>{p.text}</span></li>
          {/if}
        {/each}
      </ol>
    </div>
  {:else}
    <p class="none">No listed card holds lines to map.</p>
  {/each}
  <p class="note">Drawn to scale from the listed cards and the gaps next to them; a very short span is widened to stay visible. Lines elsewhere are not described by this view.</p>
  <p class="note">A card button moves focus to its card; Escape there comes back to the button.</p>
</div>

<style>
  .map {
    display: grid;
    gap: 18px;
  }
  .label {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    color: var(--ink-2);
    margin-bottom: 6px;
  }
  .track {
    position: relative;
    height: 22px;
    border-radius: 6px;
    background: repeating-linear-gradient(90deg, var(--rule-2) 0 2px, transparent 2px 6px);
    border: 1px solid var(--rule-2);
  }
  .mark {
    position: absolute;
    top: 3px;
    bottom: 3px;
    border-radius: 3px;
    transition: transform 0.3s var(--ease), filter 0.3s;
  }
  .mark.card {
    background: var(--ink-3);
  }
  .side-failed .mark.card {
    background: var(--coral);
  }
  .side-baseline .mark.card {
    background: var(--green);
  }
  .mark.card.on {
    transform: scaleY(1.45);
    filter: saturate(1.2);
  }
  .mark.gap {
    background: repeating-linear-gradient(135deg, var(--amber) 0 2px, transparent 2px 5px);
    opacity: 0.85;
  }
  .ends {
    display: flex;
    justify-content: space-between;
    font: 500 11px/1 var(--font-mono);
    color: var(--ink-3);
    margin-top: 5px;
  }
  /* The parts in line order: cards as buttons that wrap in rows, and each gap
     on a row of its own, where it falls between them. */
  .parts {
    list-style: none;
    margin: 10px 0 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .go {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 30px;
    padding: 3px 10px 3px 4px;
    border-radius: 9px;
    border: 1px solid var(--rule);
    background: var(--surface);
    color: var(--ink-2);
    font: 500 12px/1 var(--font-mono);
    font-variant-numeric: tabular-nums;
    transition: border-color 0.2s var(--ease), color 0.2s, background 0.2s;
  }
  .rk {
    display: inline-grid;
    place-items: center;
    min-width: 22px;
    height: 22px;
    padding: 0 4px;
    border-radius: 6px;
    background: var(--surface-2);
    color: var(--ink);
    font: 600 13px/1 var(--font-display);
  }
  .go.on {
    border-color: var(--ink-3);
    color: var(--ink);
    background: var(--raise);
  }
  @media (hover: hover) {
    .go:hover {
      border-color: var(--ink-3);
      color: var(--ink);
    }
  }
  .part.gap {
    flex-basis: 100%;
    display: flex;
    gap: 8px;
    align-items: baseline;
    font: 500 11.5px/1.45 var(--font-mono);
    color: var(--amber);
  }
  .part.gap .glyph {
    flex: none;
    width: 16px;
    height: 8px;
    border: 1px dashed var(--amber);
    border-radius: 2px;
    background: repeating-linear-gradient(135deg, color-mix(in oklab, var(--amber) 55%, transparent) 0 1.5px, transparent 1.5px 4px);
  }
  .note,
  .none {
    font-size: 12.5px;
    color: var(--ink-3);
    line-height: 1.5;
  }
</style>
