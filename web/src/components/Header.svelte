<script lang="ts">
  import ThemeToggle from "./ThemeToggle.svelte";
  import { magnet, motion, setPaused } from "../lib/motion.svelte.ts";

  let { landing, onhome, onopen, onsection }: { landing: boolean; onhome: () => void; onopen: () => void; onsection: (id: string) => void } = $props();
  let scrolled = $state(false);
  $effect(() => {
    const on = () => (scrolled = scrollY > 12);
    on();
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  });
</script>

<header class:scrolled>
  <div class="wrap bar">
    <!-- The mark: the passing check, and the failed run after it, drawn with
         the page's own signs for the two sides, on an ink tile that turns
         to paper in the dark theme. public/favicon.svg is the light theme's
         version. -->
    <button class="mark" onclick={onhome} aria-label="Aftergreen, overview">
      <svg class="glyph" viewBox="0 0 32 32" aria-hidden="true">
        <rect class="tile" width="32" height="32" rx="8" />
        <g transform="translate(3.6 3.4)">
          <path class="check" d="M3.2 12.6 L7.6 17 L14.6 7" />
          <circle class="after" cx="19.6" cy="17" r="2.8" />
        </g>
      </svg>
      <span class="word">after<em>green</em></span>
    </button>
    {#if landing}
      <nav aria-label="Sections" class:on-field={!scrolled}>
        <button onclick={() => onsection("how")}>How it works</button>
        <button onclick={() => onsection("sides")}>Two sides</button>
        <button onclick={() => onsection("limits")}>Boundaries</button>
      </nav>
    {/if}
    <div class="actions">
      <button
        class="round motion"
        class:off={motion.still}
        disabled={motion.reduced}
        aria-pressed={motion.reduced ? undefined : motion.paused}
        aria-label={motion.reduced ? "Motion is reduced by your system" : "Pause motion"}
        title={motion.reduced ? "Motion is reduced by your system" : "Pause motion"}
        onclick={() => setPaused(!motion.paused)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          {#if motion.still}<path d="M9 7 L17 12 L9 17 Z" />{:else}<rect x="8" y="7" width="3" height="10" rx="1" /><rect x="13" y="7" width="3" height="10" rx="1" />{/if}
        </svg>
      </button>
      <button class="btn btn-quiet open" use:magnet onclick={onopen}><span>Open{" "}<span class="long">a saved{" "}</span>view</span></button>
      <ThemeToggle />
    </div>
  </div>
</header>

<style>
  header {
    position: fixed;
    inset: 0 0 auto;
    z-index: 20;
    padding: 14px 0;
    transition: background 0.35s var(--ease), border-color 0.35s, padding 0.35s var(--ease);
    border-bottom: 1px solid transparent;
  }
  header.scrolled {
    padding: 8px 0;
    background: color-mix(in oklab, var(--bg) 78%, transparent);
    backdrop-filter: blur(14px) saturate(1.2);
    border-bottom-color: var(--rule-2);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 18px;
  }
  .mark {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    border: 0;
    background: none;
    padding: 4px 0;
  }
  .glyph {
    width: 28px;
    height: 28px;
    flex: none;
  }
  .tile {
    fill: var(--ink);
  }
  .check,
  .after {
    transition: transform 0.5s var(--ease-spring);
  }
  .check {
    fill: none;
    stroke: var(--mark-green);
    stroke-width: 3;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .after {
    fill: var(--mark-coral);
  }
  /* On hover the check settles and the point after it moves on a little. */
  @media (hover: hover) {
    .mark:hover .check {
      transform: translateY(-1.2px);
    }
    .mark:hover .after {
      transform: translateX(3.4px);
    }
    nav button:hover {
      text-shadow: none;
      background: color-mix(in oklab, var(--surface-2) 90%, transparent);
      color: var(--ink);
    }
    .round:not(:disabled):hover {
      border-color: var(--ink-3);
    }
  }
  .round {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 70%, transparent);
    display: grid;
    place-items: center;
    color: var(--ink);
    transition: border-color 0.25s var(--ease), opacity 0.25s;
  }
  .round svg {
    width: 18px;
    height: 18px;
    fill: currentColor;
  }
  .round:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .word {
    font: 600 21px/1 var(--font-display);
    font-variation-settings: "opsz" 72, "SOFT" 60;
    letter-spacing: -0.02em;
  }
  .word em {
    font-style: italic;
    color: var(--green);
  }
  nav {
    display: flex;
    gap: 4px;
    margin-left: 18px;
  }
  nav button {
    border: 0;
    background: none;
    padding: 8px 12px;
    border-radius: 999px;
    font-size: 14.5px;
    color: var(--ink-2);
    transition: background 0.25s, color 0.25s;
  }
  .actions {
    margin-left: auto;
    display: flex;
    gap: 10px;
    align-items: center;
  }
  .open {
    min-height: 42px;
    font-size: 14px;
  }
  @media (max-width: 860px) {
    nav {
      display: none;
    }
  }
  /* On a phone the bar keeps every control: the buttons and gaps shrink, and
     below 350 px only the mark's glyph stays. */
  @media (max-width: 400px) {
    .bar {
      gap: 12px;
    }
    .actions {
      gap: 8px;
    }
    .round {
      width: 38px;
      height: 38px;
    }
    .open {
      min-height: 38px;
    }
  }
  @media (max-width: 350px) {
    .word {
      display: none;
    }
  }
  @media (max-width: 480px) {
    .open {
      padding: 0 14px;
      font-size: 13px;
    }
    .long {
      display: none;
    }
    .word {
      font-size: 19px;
    }
  }
</style>
