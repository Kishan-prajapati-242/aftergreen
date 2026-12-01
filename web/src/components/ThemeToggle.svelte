<script lang="ts">
  import { theme, toggleTheme } from "../lib/theme.svelte.ts";

  let button: HTMLButtonElement;
  function click() {
    const r = button.getBoundingClientRect();
    toggleTheme({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  }
</script>

<button
  bind:this={button}
  class="toggle"
  class:dark={theme.current === "dark"}
  onclick={click}
  aria-label={theme.current === "dark" ? "Use the light theme" : "Use the dark theme"}
  title={theme.current === "dark" ? "Light theme" : "Dark theme"}
>
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <mask id="moon-cut">
      <rect width="24" height="24" fill="#fff" />
      <circle class="cut" cx="24" cy="6" r="7" fill="#000" />
    </mask>
    <circle class="body" cx="12" cy="12" r="5" mask="url(#moon-cut)" />
    <g class="rays">
      {#each [0, 45, 90, 135, 180, 225, 270, 315] as a (a)}
        <line x1="12" y1="2.5" x2="12" y2="4.6" transform="rotate({a} 12 12)" />
      {/each}
    </g>
  </svg>
</button>

<style>
  .toggle {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    border: 1px solid var(--rule);
    background: color-mix(in oklab, var(--surface) 70%, transparent);
    display: grid;
    place-items: center;
    color: var(--ink);
    transition: border-color 0.25s var(--ease), transform 0.4s var(--ease-spring), background 0.25s;
  }
  @media (hover: hover) {
    .toggle:hover {
      border-color: var(--ink-3);
      transform: rotate(-12deg) scale(1.06);
    }
  }
  svg {
    width: 22px;
    height: 22px;
    overflow: visible;
  }
  .body {
    fill: currentColor;
    transition: r 0.5s var(--ease);
  }
  .cut {
    transition: cx 0.5s var(--ease), cy 0.5s var(--ease);
  }
  .rays {
    transform-origin: 12px 12px;
    transition: transform 0.5s var(--ease);
  }
  .rays line {
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    transition: opacity 0.35s var(--ease);
  }
  .dark .body {
    r: 8.5px;
  }
  .dark .cut {
    cx: 16.5px;
    cy: 7.5px;
  }
  .dark .rays line {
    opacity: 0;
  }
  .dark .rays {
    transform: rotate(45deg);
  }
  /* The header's phone size, like its other round buttons. */
  @media (max-width: 400px) {
    .toggle {
      width: 38px;
      height: 38px;
    }
  }
</style>
