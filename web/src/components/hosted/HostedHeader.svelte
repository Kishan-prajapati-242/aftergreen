<script lang="ts">
  // The hosted product's header: the mark (to the welcome page), the
  // signed-in account's investigations and profile, or sign-in, and the
  // theme. It is opaque, and nothing behind it moves. The GitHub Pages build
  // keeps its own header (Header.svelte), with the demo's controls.
  import ThemeToggle from "../ThemeToggle.svelte";
  import { account } from "../../lib/account.svelte.ts";
  import type { HostedRoute } from "../../lib/account.ts";

  // Links, not buttons: each is an address, which can be opened in a new
  // tab or copied; the shell's router follows the address.
  let { route }: { route: HostedRoute } = $props();
  const me = $derived(account.me);
  const inInvestigations = $derived(route.page === "investigations" || route.page === "investigation" || route.page === "run-receive" || route.page === "log-receive");
</script>

<header>
  <div class="bar">
    <!-- The mark: the passing check, and the failed run after it, on an ink
         tile that turns to paper in the dark theme (as in Header.svelte). -->
    <!-- "#" is the welcome page's address in this shell's hash routes. -->
    <!-- svelte-ignore a11y_invalid_attribute -->
    <a class="mark" href="#" aria-label="Aftergreen, home">
      <svg class="glyph" viewBox="0 0 32 32" aria-hidden="true">
        <rect class="tile" width="32" height="32" rx="8" />
        <g transform="translate(3.6 3.4)">
          <path class="check" d="M3.2 12.6 L7.6 17 L14.6 7" />
          <circle class="after" cx="19.6" cy="17" r="2.8" />
        </g>
      </svg>
      <span class="word">after<em>green</em></span>
    </a>
    <nav aria-label="Account" translate="no">
      {#if me?.signedIn}
        <a class="link" href="#investigations" aria-current={inInvestigations ? "page" : undefined}>Investigations</a>
        <a class="link who" href="#account" aria-current={route.page === "account" ? "page" : undefined} aria-label={`Your profile, ${me.user.login}`}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="9" r="3.6" /><path d="M5.5 19.2c1.3-3.1 3.7-4.6 6.5-4.6s5.2 1.5 6.5 4.6" /></svg>
          <span class="login">{me.user.login}</span>
        </a>
      {:else if me}
        <a class="link" href="#account" aria-current={route.page === "account" ? "page" : undefined}>Sign in</a>
      {/if}
    </nav>
    <ThemeToggle />
  </div>
</header>

<style>
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--bg);
    border-bottom: 1px solid var(--rule-2);
  }
  .bar {
    width: var(--wrap);
    margin-inline: auto;
    display: flex;
    align-items: center;
    gap: 14px;
    min-height: 64px;
  }
  .mark {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    border: 0;
    background: none;
    padding: 4px 0;
    margin-right: auto;
    color: var(--ink);
    text-decoration: none;
  }
  .glyph {
    width: 28px;
    height: 28px;
    flex: none;
  }
  .tile {
    fill: var(--ink);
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
  .word {
    font: 600 21px/1 var(--font-display);
    font-variation-settings: "opsz" 72, "SOFT" 60;
    letter-spacing: -0.02em;
  }
  .word em {
    font-style: italic;
    color: var(--green-ink);
  }
  nav {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-height: 42px;
    padding: 0 14px;
    border: 1px solid transparent;
    border-radius: 999px;
    background: none;
    font: 560 14.5px/1 var(--font-ui);
    color: var(--ink-2);
    text-decoration: none;
  }
  .link[aria-current="page"] {
    color: var(--ink);
    background: var(--surface-2);
    border-color: var(--rule-2);
  }
  @media (hover: hover) {
    .link:hover {
      color: var(--ink);
      border-color: var(--rule);
    }
  }
  .who svg {
    width: 18px;
    height: 18px;
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
  }
  .login {
    max-width: 16ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (max-width: 560px) {
    .bar {
      gap: 8px;
      min-height: 58px;
    }
    .link {
      padding: 0 10px;
    }
    /* The profile keeps its icon and its accessible name. */
    .login {
      display: none;
    }
  }
  @media (max-width: 360px) {
    .word {
      display: none;
    }
  }
</style>
