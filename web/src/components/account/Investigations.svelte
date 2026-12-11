<script lang="ts">
  // #investigations: the account's saved investigations, newest first, and a
  // form for a new one: a title and a failed run's address, checked here with
  // the same rules the server applies (contracts/ts/account-api-v0.ts).
  import { LIMITS, checkText, parseRunUrl, type Investigation, type InvestigationList } from "../../../../contracts/ts/account-api-v0.ts";
  import { FAILURES } from "../../lib/account.ts";
  import { account, change, loadMe, read } from "../../lib/account.svelte.ts";
  import { announce } from "../../lib/announce.svelte.ts";

  let { onnavigate }: { onnavigate: (hash: string) => void } = $props();
  const me = $derived(account.me);

  let items = $state<Investigation[] | null>(null);
  let listProblem = $state("");
  let title = $state("");
  let runUrl = $state("");
  let saving = $state(false);
  let message = $state("");

  // Read once for each account: not again when the same account is reloaded
  // (as after a save, which leaves this page), and a late answer for an
  // account that has since changed is dropped.
  const owner = $derived(me?.signedIn ? me.user.githubId : null);
  $effect(() => {
    if (owner === null) return;
    let current = true;
    void read<InvestigationList>("/api/investigations").then((r) => {
      if (!current) return;
      if (r.ok) {
        items = r.data.investigations;
        listProblem = "";
      } else listProblem = FAILURES[r.code];
    });
    return () => {
      current = false;
    };
  });

  const full = $derived(!!me?.signedIn && me.investigations.count >= me.investigations.limit);

  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (saving || full) return;
    const t = checkText(title, LIMITS.titleMax);
    if (!t.ok) {
      message = FAILURES["invalid-title"];
      return;
    }
    if (!parseRunUrl(runUrl).ok) {
      message = FAILURES["invalid-run-url"];
      return;
    }
    saving = true;
    const r = await change<{ investigation: Investigation }>("POST", "/api/investigations", { title: t.value, runUrl: runUrl.trim() });
    saving = false;
    if (!r.ok) {
      message = FAILURES[r.code];
      return;
    }
    title = "";
    runUrl = "";
    message = "";
    announce("Investigation saved.");
    await loadMe(true);
    onnavigate(`investigations/${r.data.investigation.id}`);
  }

  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

{#if me && !me.signedIn}
  <div class="wrap">
    <h1>Investigations</h1>
    <p class="note">Sign in to save investigations.</p>
    <div class="actions">
      <a class="btn btn-primary" href="#account">Sign in</a>
    </div>
  </div>
{:else if me?.signedIn}
  <div class="wrap page">
    <h1>Investigations</h1>
    <p class="lead">
      An investigation starts as a title and the address of one failed run in a public repository. Open it to read the run from GitHub, choose its failed job, and
      get that job's log.
    </p>

    <form class="card" onsubmit={save} autocomplete="off" aria-labelledby="new-title">
      <h2 id="new-title">New investigation</h2>
      <div class="fields">
        <div class="field">
          <label for="inv-title">Title</label>
          <input id="inv-title" type="text" bind:value={title} spellcheck="false" autocomplete="off" oninput={() => (message = "")} />
        </div>
        <div class="field">
          <label for="inv-run">Failed run's address</label>
          <input
            id="inv-run"
            type="text"
            inputmode="url"
            bind:value={runUrl}
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            aria-describedby="inv-run-hint"
            oninput={() => (message = "")}
          />
          <p class="hint" id="inv-run-hint">
            Copied from the run's page on github.com: <span class="shape">https://github.com/OWNER/REPO/actions/runs/ID</span>, or one of its attempts or jobs.
          </p>
        </div>
      </div>
      <div class="actions">
        <!-- aria-disabled, not disabled: focus stays on the button while it
             saves. -->
        <button class="btn btn-primary" type="submit" aria-disabled={saving || full ? "true" : undefined}>Save</button>
      </div>
      <p class="status" role="status">{full ? FAILURES["limit-reached"] : message}</p>
    </form>

    <section class="card" aria-labelledby="saved-title">
      <h2 id="saved-title">Saved <span class="count">{me.investigations.count} of {me.investigations.limit}</span></h2>
      {#if listProblem}
        <p class="problem" role="alert">{listProblem}</p>
      {:else if items === null}
        <p class="status">Loading…</p>
      {:else if items.length === 0}
        <p class="fine">None yet.</p>
      {:else}
        <ul class="items" role="list">
          {#each items as item (item.id)}
            <li>
              <a class="item" href={`#investigations/${item.id}`}>
                <strong>{item.title}</strong>
                <span
                  >{item.run.owner}/{item.run.repo} · run {item.run.runId}{item.run.attempt === null ? "" : `, attempt ${item.run.attempt}`}{item.run.jobId === null
                    ? ""
                    : `, job ${item.run.jobId}`} · {day(item.createdAt)}</span
                >
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
{/if}

<style>
  .page {
    display: grid;
    gap: 18px;
    justify-items: start;
  }
  .page > :global(*) {
    max-width: min(900px, 100%);
  }
  .page h1 {
    margin-bottom: 0;
  }
  .lead {
    font-size: 16.5px;
    line-height: 1.6;
    color: var(--ink-2);
    max-width: 66ch;
  }
  .fields {
    display: grid;
    gap: 16px;
    margin-top: 12px;
  }
  .hint {
    font-size: 13.5px;
    color: var(--ink-2);
  }
  .shape {
    font: 500 12.5px/1.5 var(--font-mono);
    overflow-wrap: anywhere;
  }
  .count {
    font: 500 14px/1 var(--font-mono);
    color: var(--ink-2);
    margin-left: 8px;
  }
  .items {
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .item {
    width: 100%;
    display: grid;
    color: var(--ink);
    text-decoration: none;
    gap: 4px;
    text-align: left;
    padding: 13px 16px;
    border-radius: var(--radius-s);
    border: 1px solid var(--rule);
    background: var(--raise);
    transition: border-color 0.2s var(--ease);
  }
  .item strong {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .item span {
    font: 500 12.5px/1.45 var(--font-mono);
    color: var(--ink-2);
    overflow-wrap: anywhere;
  }
  @media (hover: hover) {
    .item:hover {
      border-color: var(--ink-3);
    }
  }
</style>
