<script lang="ts">
  // #investigations/ID: one saved investigation, what was read from GitHub
  // for it, the failed job chosen, and the way to that job's log. With
  // receive, this is also where a run read returns from GitHub
  // (#investigations/ID/run/receive): the read is finished from here, once.
  // What is shown is what is stored: the run's address, and the run snapshot
  // and log receipts the server kept (contracts/ts/account-api-v0.ts).
  import { untrack } from "svelte";
  import type { InvestigationDetail, JobSummary, ReadError, RunRead } from "../../../../contracts/ts/account-api-v0.ts";
  import { FAILURES, READ_MESSAGES, authorizeLogPath, authorizeRunPath, type Failure } from "../../lib/account.ts";
  import { account, change, loadMe, read } from "../../lib/account.svelte.ts";
  import { announce } from "../../lib/announce.svelte.ts";
  import { bytesText, duration, moment, outcome, retryText } from "../../lib/format.ts";
  import NotYet from "./NotYet.svelte";

  // The route checked the ID's shape (lib/account.ts).
  let { id, error, receive, onnavigate }: { id: string; error: ReadError | null; receive: boolean; onnavigate: (hash: string) => void } = $props();
  const me = $derived(account.me);

  let item = $state<InvestigationDetail | null>(null);
  let problem = $state("");
  let readProblem = $state<{ text: string; retry: string; sure: boolean } | null>(null);
  let note = $state("");
  let receiving = $state(false);
  // After a run read finished here: whether GitHub confirmed that it
  // revoked the read's token.
  let justRead = $state<{ revoked: boolean } | null>(null);
  let choosing = $state<number | null>(null);
  let chooseProblem = $state("");
  // The failed job picked in the list, saved as soon as it is picked.
  let picked = $state<number | null>(null);
  let confirming = $state(false);
  let busy = $state(false);

  // Failures after which nothing can have been kept. After the others the
  // server may have kept the read, so the page reads what it kept.
  const UNSURE: readonly Failure[] = ["server-error", "network", "unexpected"];

  // Once for each account and page: a run read is finished first, when this
  // is where it returned, then the investigation is read. A late answer for
  // an earlier account is dropped. The work runs untracked, so that nothing
  // it reads (the session's CSRF token, for one) can start it again: the
  // read's code can be used only once.
  const owner = $derived(me?.signedIn ? me.user.githubId : null);
  $effect(() => {
    if (owner === null) return;
    let current = true;
    const path: `/api/${string}` = `/api/investigations/${id}`;
    const finishing = receive;
    untrack(() => {
      void (async () => {
        if (finishing) {
          receiving = true;
          const r = await change<RunRead>("POST", `${path}/run`);
          if (!current) return;
          receiving = false;
          if (r.ok) {
            settle(r.data.investigation);
            justRead = { revoked: r.data.tokenRevoked };
            announce("The run was read from GitHub.");
            return;
          }
          if (r.code === "no-pending-read") note = FAILURES["no-pending-read"];
          else readProblem = { text: FAILURES[r.code], retry: retryText(r.retryAt), sure: !UNSURE.includes(r.code) };
        }
        const g = await read<{ investigation: InvestigationDetail }>(path);
        if (!current) return;
        if (g.ok) settle(g.data.investigation);
        else problem = FAILURES[g.code];
      })();
    });
    return () => {
      current = false;
    };
  });

  const github = $derived(item?.github ?? null);
  const failed = $derived(github ? github.jobs.filter((j) => j.conclusion === "failure" && j.status === "completed") : []);
  const selected = $derived(item && github ? (github.jobs.find((j) => j.id === item?.selectedJobId) ?? null) : null);
  const receipt = $derived(item && selected ? (item.logs.find((l) => l.jobId === selected.id) ?? null) : null);
  const named = $derived(item && github && item.run.jobId !== null ? (github.jobs.find((j) => j.id === item?.run.jobId) ?? null) : null);
  const counts = $derived.by(() => {
    const m = new Map<string, number>();
    for (const j of github?.jobs ?? []) m.set(outcome(j.status, j.conclusion), (m.get(outcome(j.status, j.conclusion)) ?? 0) + 1);
    return [...m].map(([k, n]) => `${n} ${k}`).join(", ");
  });

  function settle(next: InvestigationDetail) {
    item = next;
    picked = next.selectedJobId;
  }

  // A pick is saved at once. The list stays usable while it saves (the
  // arrow keys move through a radio group, picking each job in turn): picks
  // made meanwhile are saved after it, the last one winning. After a failed
  // save the list shows the choice the server kept: read again when the
  // server may have saved it anyway (UNSURE), as the contract asks.
  let saving = false;
  async function choose() {
    if (saving || !item) return;
    saving = true;
    for (;;) {
      const saved: InvestigationDetail | null = item;
      const want: number | null = picked;
      if (saved === null || want === null || want === saved.selectedJobId) break;
      choosing = want;
      chooseProblem = "";
      const r = await change<{ investigation: InvestigationDetail }>("PATCH", `/api/investigations/${id}`, { selectedJobId: want });
      if (r.ok) {
        const next: InvestigationDetail = r.data.investigation;
        item = next;
        if (picked === want) announce(`Chose ${next.github?.jobs.find((j) => j.id === want)?.name ?? `job ${want}`}.`);
        continue;
      }
      chooseProblem = FAILURES[r.code];
      if (UNSURE.includes(r.code)) {
        const g = await read<{ investigation: InvestigationDetail }>(`/api/investigations/${id}`);
        if (g.ok) item = g.data.investigation;
      }
      // A pick made meanwhile is saved next; otherwise the list goes back to
      // the choice kept.
      if (picked === want) {
        picked = item?.selectedJobId ?? saved.selectedJobId;
        break;
      }
    }
    choosing = null;
    saving = false;
  }

  async function remove() {
    if (busy) return;
    busy = true;
    const r = await change<void>("DELETE", `/api/investigations/${id}`);
    busy = false;
    if (!r.ok) {
      problem = FAILURES[r.code];
      return;
    }
    announce("Investigation deleted.");
    await loadMe(true);
    onnavigate("investigations");
  }

  const stepText = (job: JobSummary) =>
    job.failedSteps.length === 0 ? "GitHub reported no failed step" : `Failed step${job.failedSteps.length > 1 ? "s" : ""}: ${job.failedSteps.map((s) => `${s.number}. ${s.name ?? "unnamed"}`).join("; ")}`;
</script>

{#if me && !me.signedIn}
  <div class="wrap">
    <h1>Investigation</h1>
    <p class="note">Sign in to open your investigations.</p>
    <div class="actions">
      <a class="btn btn-primary" href="#account">Sign in</a>
    </div>
  </div>
{:else if problem}
  <div class="wrap">
    <h1>Investigation</h1>
    <p class="problem" role="alert">{problem}</p>
    <div class="actions">
      <a class="btn btn-quiet" href="#investigations">All investigations</a>
    </div>
  </div>
{:else if !item}
  <div class="wrap">
    <p class="status" role="status">{receiving ? "Reading the run from GitHub…" : "Loading…"}</p>
  </div>
{:else}
  <div class="wrap page">
    <a class="back" href="#investigations"><span aria-hidden="true">←</span>All investigations</a>
    <p class="eyebrow">Investigation</p>
    <h1>{item.title}</h1>
    <p class="where">
      <a href={item.run.url} rel="noreferrer">{item.run.owner}/{item.run.repo} · run {item.run.runId}{item.run.attempt === null ? "" : ` · attempt ${item.run.attempt}`}{item.run.jobId === null
          ? ""
          : ` · job ${item.run.jobId}`}</a
      >
      <span class="saved">saved {moment(item.createdAt)}</span>
    </p>

    {#if error}<p class="problem" role="alert">{READ_MESSAGES[error]}</p>{/if}
    {#if readProblem}<p class="problem" role="alert">
        {readProblem.text}{readProblem.retry ? ` ${readProblem.retry}` : ""}{readProblem.sure
          ? " Nothing new was kept."
          : " The read may or may not have been kept; this page shows what is."}
      </p>{/if}
    {#if note}<p class="calm" role="status">{note}{github ? " What was read before is shown below." : ""}</p>{/if}
    {#if justRead}<p class="calm" role="status">
        {justRead.revoked
          ? "Read from GitHub just now. GitHub confirmed that it revoked the token used for the read; the server kept no copy of it."
          : "Read from GitHub just now. GitHub did not confirm that it revoked the token used for the read. The server kept no copy of it; to end it for certain, revoke Aftergreen in your GitHub settings, under Applications."}
      </p>{/if}

    <section class="card" aria-labelledby="run-h">
      <h2 id="run-h">The run on GitHub</h2>
      {#if !github}
        <p>Nothing has been read from GitHub for this investigation yet.</p>
        <p class="fine">
          GitHub may ask you to approve Aftergreen again, or send you straight back. The token GitHub gives is used for this one read; then the server asks
          GitHub to revoke it, and says here whether GitHub confirmed. It is never stored or sent to this page. The run must be in a public repository.
        </p>
        <div class="actions">
          <a class="btn btn-primary" href={authorizeRunPath(item.id)}>Read this run from GitHub</a>
        </div>
      {:else}
        <dl>
          <dt>Workflow</dt>
          <dd>{github.workflowName ?? "Not named"}{#if github.workflowPath}<span class="path">{` · ${github.workflowPath}`}</span>{/if}</dd>
          <dt>Run title</dt>
          <dd>{github.title ?? "None"}</dd>
          <dt>Attempt</dt>
          <dd>
            {github.attempt} of {github.latestAttempt}{github.attempt === github.latestAttempt ? "" : ". This investigation keeps the attempt it read first; later reads read it again."}
          </dd>
          <dt>Outcome</dt>
          <dd><span class="outcome" class:bad={github.conclusion === "failure"}>{outcome(github.status, github.conclusion)}</span></dd>
          <dt>Trigger</dt>
          <dd>{github.event ?? "Not given"}{github.branch ? ` on ${github.branch}` : ""}</dd>
          <dt>Commit</dt>
          <dd><code title={github.headSha}>{github.headSha.slice(0, 7)}</code></dd>
          <dt>Started</dt>
          <dd>{github.startedAt ? moment(github.startedAt) : "Not given"}</dd>
          <dt>Jobs</dt>
          <dd>{github.jobs.length === github.jobsTotal ? `${github.jobsTotal}: ${counts}` : `${github.jobs.length} listed of ${github.jobsTotal} (${counts}); GitHub's list was cut at the first ${github.jobs.length}`}</dd>
          <dt>Read</dt>
          <dd>{moment(github.readAt)}, by you</dd>
        </dl>
        <div class="actions">
          <a class="btn btn-quiet" href={authorizeRunPath(item.id)}>Read it again</a>
        </div>
      {/if}
    </section>

    {#if github}
      <section class="card" aria-labelledby="failed-h">
        <h2 id="failed-h">Failed jobs</h2>
        {#if named && !(named.conclusion === "failure" && named.status === "completed")}
          <p class="calm">The job the saved address names, {named.name ?? `job ${named.id}`}, did not fail: it {outcome(named.status, named.conclusion)}.</p>
        {:else if item.run.jobId !== null && !named}
          <p class="calm">The job the saved address names, {item.run.jobId}, is not among the jobs listed for attempt {github.attempt}.</p>
        {/if}
        {#if failed.length === 0}
          <p>No job of attempt {github.attempt} failed{github.jobs.length < github.jobsTotal ? " among those listed" : ""}.</p>
        {:else}
          <fieldset class="jobs" aria-busy={choosing !== null}>
            <legend>
              {github.jobs.length < github.jobsTotal
                ? `${failed.length === 1 ? "One job" : `${failed.length} jobs`} of the ${github.jobs.length} listed failed. GitHub reported ${github.jobsTotal} jobs for attempt ${github.attempt}, so others may have failed too. Choose the one to look into.`
                : failed.length === 1
                  ? `One job of attempt ${github.attempt} failed.`
                  : `${failed.length} jobs of attempt ${github.attempt} failed. Choose the one to look into.`}
            </legend>
            {#each failed as job (job.id)}
              <div class="job" class:chosen={picked === job.id}>
                <input
                  type="radio"
                  id={`job-${job.id}`}
                  name="failed-job"
                  autocomplete="off"
                  checked={picked === job.id}
                  onchange={() => {
                    picked = job.id;
                    void choose();
                  }}
                />
                <label for={`job-${job.id}`}>
                  <strong>{job.name ?? `Job ${job.id}`}</strong>
                  <span class="meta">{stepText(job)}</span>
                  <span class="meta mono">job {job.id}{job.startedAt && job.completedAt ? ` · ran ${duration(job.startedAt, job.completedAt)}` : ""}</span>
                </label>
                <a class="gh" href={job.url} rel="noreferrer">On GitHub<span class="visually-hidden">: {job.name ?? `job ${job.id}`}</span></a>
              </div>
            {/each}
          </fieldset>
          <p class="status" role="status">{choosing !== null ? "Saving the choice…" : chooseProblem}</p>
        {/if}
      </section>

      <section class="card" aria-labelledby="log-h">
        <h2 id="log-h">The chosen job's log</h2>
        {#if !selected}
          <p>{failed.length > 0 ? "Choose a failed job above." : "There is no failed job to read a log from."}</p>
        {:else}
          <p><strong>{selected.name ?? `Job ${selected.id}`}</strong></p>
          {#if receipt}
            <p class="fine">
              Last received by the server {moment(receipt.receivedAt)}: {bytesText(receipt.bytes)}, {receipt.extent === "complete"
                ? "complete"
                : receipt.extent === "prefix"
                  ? "only its first part"
                  : "possibly incomplete"}, SHA-256 <code class="sha">{receipt.sha256}</code>. The log itself was not kept; get it again to see it.
            </p>
          {/if}
          <p class="fine">
            Another GitHub authorization, as for the run. With its token the server asks GitHub where the log is, then asks GitHub to revoke the token, downloads
            the log from GitHub's log storage (which needs no token) and passes it to this tab. It keeps the log's size, SHA-256, whether it arrived complete, the
            size the storage declared, and when; not its text. {github.event === "push"
              ? "On the log's page, you can then make a checked evidence bundle of it in this tab, redacted by Aftergreen's rules."
              : `Evidence bundles take only push runs, and ${github.event === null ? "GitHub did not say what triggered this run" : `this run was triggered by ${github.event}`}, so the log's page cannot make one of it.`}
          </p>
          <div class="actions">
            <a class="btn btn-primary" href={authorizeLogPath(item.id, selected.id)}>{receipt ? "Get the log again" : "Get this job's log"}</a>
          </div>
        {/if}
      </section>

      <details class="card all">
        <summary>All {github.jobs.length} listed jobs of attempt {github.attempt}</summary>
        <ul class="all-jobs" role="list">
          {#each github.jobs as job (job.id)}
            <li>
              <span class="dot" class:bad={job.conclusion === "failure"} aria-hidden="true"></span>
              <span class="name">{job.name ?? `Job ${job.id}`}</span>
              <span class="meta">{outcome(job.status, job.conclusion)}</span>
            </li>
          {/each}
        </ul>
      </details>
    {/if}

    <NotYet event={github?.event ?? null} />

    <section class="card" aria-label="Delete">
      {#if confirming}
        <p>Delete “{item.title}”, with what was read for it? It cannot be brought back.</p>
        <div class="actions">
          <button class="btn btn-primary" onclick={remove} aria-disabled={busy ? "true" : undefined}>Delete it</button>
          <button class="btn btn-quiet" onclick={() => (confirming = false)}>Keep it</button>
        </div>
      {:else}
        <button class="btn btn-quiet" onclick={() => (confirming = true)}>Delete this investigation</button>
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
  .where {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    font: 500 14px/1.5 var(--font-mono);
    color: var(--ink-2);
    overflow-wrap: anywhere;
  }
  .saved {
    color: var(--ink-3);
  }
  .path {
    font: 500 13.5px/1.5 var(--font-mono);
    color: var(--ink-2);
  }
  .outcome {
    font-weight: 600;
  }
  .outcome.bad {
    color: var(--coral-ink);
  }
  .card :global(dl) {
    margin-top: 10px;
  }
  .jobs {
    border: 0;
    margin: 10px 0 0;
    padding: 0;
    display: grid;
    gap: 10px;
    width: 100%;
  }
  .jobs legend {
    padding: 0;
    margin-bottom: 10px;
    color: var(--ink-2);
    font-size: 15px;
  }
  .job {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: 6px 12px;
    align-items: start;
    padding: 14px 16px;
    border-radius: var(--radius-s);
    border: 1px solid var(--rule);
    background: var(--raise);
  }
  .job.chosen {
    border-color: color-mix(in oklab, var(--coral) 60%, var(--rule));
    box-shadow: inset 3px 0 0 var(--coral);
  }
  .job input {
    margin: 4px 0 0;
    width: 18px;
    height: 18px;
    accent-color: var(--coral);
  }
  .job label {
    display: grid;
    gap: 3px;
    cursor: pointer;
  }
  .job strong {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .meta {
    font-size: 14px;
    color: var(--ink-2);
    overflow-wrap: anywhere;
  }
  .mono {
    font: 500 12.5px/1.5 var(--font-mono);
    color: var(--ink-3);
  }
  .gh {
    font-size: 14px;
    white-space: nowrap;
  }
  .sha {
    overflow-wrap: anywhere;
    font-size: 12.5px;
  }
  .all summary {
    cursor: pointer;
    font: 560 16px/1.4 var(--font-ui);
  }
  .all-jobs {
    list-style: none;
    margin: 14px 0 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .all-jobs li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: 10px;
    align-items: baseline;
    font-size: 14.5px;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--ink-3);
    transform: translateY(-1px);
  }
  .dot.bad {
    background: var(--coral);
  }
  .name {
    overflow-wrap: anywhere;
  }
  @media (max-width: 560px) {
    .job {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .gh {
      grid-column: 2;
    }
  }
</style>
