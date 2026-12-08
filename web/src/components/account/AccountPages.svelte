<script lang="ts">
  // The hosted product's account and investigation pages: the profile and
  // sign-in (#account), the saved investigations (#investigations), one of
  // them (#investigations/ID, and where a run read returns), and a job's log
  // as received (#investigations/ID/jobs/JOB/log/receive). Their shared
  // styles are here.
  import type { HostedRoute } from "../../lib/account.ts";
  import { FAILURES } from "../../lib/account.ts";
  import { account, loadMe } from "../../lib/account.svelte.ts";
  import Profile from "./Profile.svelte";
  import Investigations from "./Investigations.svelte";
  import InvestigationView from "./InvestigationView.svelte";
  import LogReceive from "./LogReceive.svelte";

  let { route, onnavigate }: { route: Exclude<HostedRoute, { page: "welcome" }>; onnavigate: (hash: string) => void } = $props();
  $effect(() => {
    void loadMe();
  });
</script>

<!-- translate="no": a browser's page translation would send the account's
     names, titles, run details and logs to a translation service. -->
<div class="account-page" translate="no">
  {#if !account.me}
    <div class="wrap">
      <p class="status" role="status">{account.failed ? FAILURES[account.failed] : "Loading your account…"}</p>
    </div>
  {:else if route.page === "account"}
    <Profile error={route.error} {onnavigate} />
  {:else if route.page === "investigations"}
    <Investigations {onnavigate} />
  {:else if route.page === "investigation" || route.page === "run-receive"}
    {#key `${route.page}/${route.id}`}
      <InvestigationView id={route.id} error={route.page === "investigation" ? route.error : null} receive={route.page === "run-receive"} {onnavigate} />
    {/key}
  {:else}
    {#key `${route.id}/${route.jobId}`}
      <LogReceive id={route.id} jobId={route.jobId} {onnavigate} />
    {/key}
  {/if}
</div>

<style>
  .account-page {
    position: relative;
    padding: clamp(28px, 5vw, 48px) 0 72px;
  }
  /* One column for every page, as wide as the welcome page's, so that
     content starts at the same left edge on each. */
  .account-page :global(.wrap) {
    width: min(1080px, var(--wrap));
  }
  .account-page :global(.back) {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: none;
    border: 0;
    padding: 6px 0;
    font-weight: 560;
    color: var(--ink-2);
    text-decoration: none;
  }
  .account-page :global(h1) {
    font-size: clamp(30px, 4vw, 46px);
    margin: 6px 0 16px;
    overflow-wrap: anywhere;
  }
  .account-page :global(.note) {
    width: fit-content;
    max-width: 100%;
    padding: 14px 18px;
    border-radius: var(--radius);
    border: 1px solid var(--rule-2);
    background: var(--surface);
    font-size: 15px;
    line-height: 1.6;
    color: var(--ink-2);
  }
  .account-page :global(.note p) {
    max-width: 72ch;
  }
  .account-page :global(.note strong) {
    color: var(--ink);
  }
  .account-page :global(.panel) {
    margin-top: 28px;
    display: grid;
    gap: 10px;
    justify-items: start;
  }
  .account-page :global(.panel > *) {
    max-width: 100%;
  }
  .account-page :global(.actions) {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 18px;
  }
  .account-page :global(.field) {
    display: grid;
    gap: 6px;
    width: min(560px, 100%);
  }
  .account-page :global(.field label) {
    font-size: 14px;
    font-weight: 560;
    color: var(--ink-2);
  }
  /* 16px: Safari on iOS zooms into a field with smaller text when it is
     focused. */
  .account-page :global(.field input) {
    min-height: 46px;
    padding: 0 14px;
    border-radius: var(--radius-s);
    border: 1px solid var(--field-border);
    background: var(--raise);
    font-size: 16px;
  }
  .account-page :global(.status) {
    min-height: 1.6em;
    font-size: 14px;
    color: var(--ink-2);
  }
  .account-page :global(.problem) {
    padding: 12px 16px;
    border-radius: var(--radius-s);
    border: 1px solid color-mix(in oklab, var(--coral) 55%, var(--rule));
    border-left-width: 4px;
    background: var(--surface);
    color: var(--ink);
    font-size: 15px;
    line-height: 1.55;
    max-width: 72ch;
  }
  .account-page :global(.calm) {
    padding: 12px 16px;
    border-radius: var(--radius-s);
    border: 1px solid var(--rule);
    border-left: 4px solid var(--focus);
    background: var(--surface);
    color: var(--ink);
    font-size: 15px;
    line-height: 1.55;
    max-width: 72ch;
  }
  .account-page :global(.card) {
    width: 100%;
    padding: 22px clamp(16px, 3vw, 26px) 24px;
    border-radius: var(--radius);
    border: 1px solid var(--rule-2);
    background: var(--surface);
  }
  .account-page :global(.card h2) {
    font-size: 23px;
    margin-bottom: 6px;
  }
  .account-page :global(.fine) {
    font-size: 14px;
    line-height: 1.55;
    color: var(--ink-2);
    max-width: 72ch;
  }
  /* Paragraphs of fine print apart from each other, and from a list of
     facts above them. */
  .account-page :global(.card > .fine + .fine) {
    margin-top: 8px;
  }
  .account-page :global(.card > dl + .fine) {
    margin-top: 14px;
  }
  .account-page :global(a:not(.btn, .back, .item)) {
    color: var(--ink);
    text-decoration-color: color-mix(in oklab, var(--ink) 40%, transparent);
    text-underline-offset: 3px;
  }
  .account-page :global(dl) {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 8px 18px;
    margin: 0;
    font-size: 15px;
  }
  .account-page :global(dt) {
    color: var(--ink-3);
  }
  .account-page :global(dd) {
    margin: 0;
    max-width: 72ch;
    overflow-wrap: anywhere;
  }
  @media (max-width: 560px) {
    .account-page :global(dl) {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
    }
    .account-page :global(dd) {
      margin-bottom: 8px;
    }
  }
</style>
