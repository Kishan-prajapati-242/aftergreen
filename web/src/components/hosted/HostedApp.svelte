<script lang="ts">
  // The hosted product's shell (main-worker.ts): its header, the welcome
  // page, the account and investigation pages, and one router. Nothing here
  // moves on its own: there is no animated background and so no pause
  // control, and the reading surfaces are opaque. The demo, the saved-view
  // opener and the question page belong to the GitHub Pages build
  // (App.svelte), which this shell does not include.
  import { tick } from "svelte";
  import HostedHeader from "./HostedHeader.svelte";
  import Welcome from "./Welcome.svelte";
  import AccountPages from "../account/AccountPages.svelte";
  import { parseHostedRoute, type HostedRoute } from "../../lib/account.ts";
  import { account, loadMe } from "../../lib/account.svelte.ts";
  import { announce, status } from "../../lib/announce.svelte.ts";

  let route = $state<HostedRoute>(parseHostedRoute(location.hash));
  let main: HTMLElement;

  // A new page starts at its top, with focus on its heading (or on the main
  // region while the heading is not there yet), so that a keyboard or a
  // screen reader starts there too.
  function show(next: HostedRoute) {
    route = next;
    scrollTo(0, 0);
    if (next.page === "welcome") announce("Home.");
    void tick().then(() => {
      const target = main.querySelector<HTMLElement>("h1") ?? main;
      target.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: true });
      target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
    });
  }

  // Every change of page goes through the address, and so through one
  // hashchange. When the address is already there, the page is shown
  // directly.
  function navigate(hash: string) {
    if (location.hash.replace(/^#/, "") === hash) {
      const next = parseHostedRoute(location.hash);
      if (JSON.stringify(next) !== JSON.stringify(route)) show(next);
      return;
    }
    location.hash = hash;
  }

  $effect(() => {
    const on = () => {
      const next = parseHostedRoute(location.hash);
      if (JSON.stringify(next) !== JSON.stringify(route)) show(next);
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  });
  $effect(() => {
    void loadMe();
  });

  // Each page's own title, for tabs, history and screen readers. It names
  // the kind of page only: no investigation title, run or job, so that none
  // of them is written into the browser's history.
  const TITLES: Record<HostedRoute["page"], string> = {
    welcome: "Aftergreen",
    account: "Sign in · Aftergreen",
    investigations: "Investigations · Aftergreen",
    investigation: "Investigation · Aftergreen",
    // Where a run read returns; once finished it shows the investigation.
    "run-receive": "Investigation · Aftergreen",
    "log-receive": "Job log · Aftergreen",
  };
  $effect(() => {
    document.title = route.page === "account" && account.me?.signedIn ? "Your profile · Aftergreen" : TITLES[route.page];
  });
</script>

<HostedHeader {route} />

<main bind:this={main}>
  {#if route.page === "welcome"}
    <Welcome />
  {:else}
    <AccountPages {route} onnavigate={navigate} />
  {/if}
</main>

<!-- Changes of page, and results, said without moving focus. -->
<div class="visually-hidden" role="status">{status.text}</div>

<style>
  /* The hosted build's adjustments to the shared tokens and controls of
     app.css, which the GitHub Pages build also uses and which stays as it
     is. Text fields get a border of at least 3:1 against the cards (WCAG
     1.4.11; --rule is about 1.5:1). In the dark theme, secondary and quiet
     text step further down from body text, as they do in the light theme,
     while staying above 6:1 on the cards. */
  :global(:root:root) {
    --field-border: #857c6f;
  }
  @media (prefers-color-scheme: dark) {
    :global(:root:root:not([data-theme="light"])) {
      --ink-2: #ccc8bf;
      --ink-3: #a29e96;
      --field-border: #76807a;
    }
  }
  :global(:root:root[data-theme="dark"]) {
    --ink-2: #ccc8bf;
    --ink-3: #a29e96;
    --field-border: #76807a;
  }
  /* Upright: the italic serif's b reads as a 6 at this size. */
  :global(.eyebrow) {
    font-style: normal;
  }
  /* A control that cannot be used now looks it, and does not react to the
     pointer. Controls that may hold focus are marked aria-disabled rather
     than disabled, so that focus stays on them. */
  :global(.btn:disabled),
  :global(.btn[aria-disabled="true"]) {
    opacity: 0.55;
    cursor: not-allowed;
    box-shadow: none;
    transform: none;
  }
  @media (hover: hover) {
    :global(.btn-primary:disabled:hover),
    :global(.btn-primary[aria-disabled="true"]:hover) {
      background: var(--ink);
      box-shadow: none;
    }
    :global(.btn-quiet:disabled:hover),
    :global(.btn-quiet[aria-disabled="true"]:hover) {
      border-color: var(--rule);
      background: color-mix(in oklab, var(--surface) 92%, transparent);
    }
  }
  main {
    position: relative;
    min-height: calc(100vh - 65px);
  }
  main:focus,
  main :global(h1:focus) {
    outline: none;
  }
</style>
