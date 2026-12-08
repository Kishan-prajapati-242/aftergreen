<script lang="ts">
  // #investigations/ID/jobs/JOB/log/receive: where a log read returns from
  // GitHub, and the view of what arrived. The read is finished from here,
  // once (POST .../jobs/JOB/log): the server exchanges GitHub's
  // authorization, asks GitHub for the job's log, downloads it from the
  // address GitHub gives, and passes the bytes on with what it knows of them
  // (contracts/account-api-v0.md, "Reading from GitHub"). The bytes stay in
  // this tab's memory: they are not stored, put in the address or written
  // anywhere, and leaving the page, reloading it or closing it drops them:
  // a page the browser keeps for Back drops them as it is put away.
  //
  // The lines are numbered, cleaned and matched as the collector does
  // (lib/logtext.ts). The text shown is raw: not redacted, and not a bundle.
  // When asked, the page builds an evidence bundle v2 of it in this tab
  // (lib/evidence.ts), which both of the contract's validators must accept;
  // the bundle is kept, as the text is, only on this page.
  import { flushSync, onDestroy, tick, untrack } from "svelte";
  import { LIMITS, type InvestigationDetail } from "../../../../contracts/ts/account-api-v0.ts";
  import { FAILURES, authorizeLogPath, type Failure, type ReceivedLog } from "../../lib/account.ts";
  import { account, finishLog, read } from "../../lib/account.svelte.ts";
  import { announce } from "../../lib/announce.svelte.ts";
  import { sha256Hex } from "../../lib/digest.ts";
  import { bytesText, moment, retryText } from "../../lib/format.ts";
  import { buildBundle, bundleTextParts, readiness, type Outcome, type OmittedReason } from "../../lib/evidence.ts";
  import { displayParts, readLog, summarize, type LogLine, type MarkerSummary } from "../../lib/logtext.ts";
  import NotYet from "./NotYet.svelte";

  let { id, jobId }: { id: string; jobId: number; onnavigate: (hash: string) => void } = $props();
  const me = $derived(account.me);

  let phase = $state<"receiving" | "shown" | "not-kept" | "failed">("receiving");
  let failed = $state<{ code: Failure; text: string } | null>(null);
  let log = $state.raw<ReceivedLog | null>(null);
  let lines = $state.raw<LogLine[]>([]);
  let summary = $state.raw<MarkerSummary[]>([]);
  // The SHA-256 of the bytes as this tab computes it: undefined while it is
  // computed, null if this browser cannot compute one.
  let localSha = $state<string | null | undefined>(undefined);
  let item = $state.raw<InvestigationDetail | null>(null);

  // Once for each account: the read is finished, then the investigation is
  // read for the job's name and its receipts. A late answer for an earlier
  // account is dropped. The work runs untracked, so that nothing it reads
  // (the session's CSRF token, for one) can start it again: the read's code
  // can be used only once.
  const owner = $derived(me?.signedIn ? me.user.githubId : null);
  $effect(() => {
    if (owner === null) return;
    let current = true;
    const path: `/api/${string}` = `/api/investigations/${id}/jobs/${jobId}/log`;
    const detailPath: `/api/${string}` = `/api/investigations/${id}`;
    untrack(() => void finish(path, detailPath, () => current));
    return () => {
      current = false;
    };
  });

  // The read's end: the log, or why there is none; then the investigation,
  // for the job's name and its receipts. current() is false once the page
  // has moved on.
  async function finish(path: `/api/${string}`, detailPath: `/api/${string}`, current: () => boolean) {
    const r = await finishLog(path);
    if (!current()) return;
    if (r.ok && r.data.jobId === jobId) {
      log = r.data;
      lines = readLog(r.data.bytes);
      summary = summarize(lines);
      phase = "shown";
      announce(`The log arrived: ${lines.length.toLocaleString("en")} lines.`);
      void sha256Hex(r.data.bytes.buffer).then((h) => {
        if (current()) localSha = h;
      });
    } else if (r.ok) {
      phase = "failed";
      failed = { code: "unexpected", text: FAILURES.unexpected };
    } else if (r.code === "no-pending-read") phase = "not-kept";
    else {
      phase = "failed";
      const retry = retryText(r.retryAt);
      failed = { code: r.code, text: `${FAILURES[r.code]}${retry ? ` ${retry}` : ""}` };
    }
    readCurrent = current;
    await readItem(detailPath, current);
  }

  // The investigation, read after the log: its run read's facts are what a
  // bundle holds. That read can fail on its own; the page then says so and
  // can ask again, which needs no new authorization, as the log stays here.
  let itemProblem = $state<string | null>(null);
  let itemRetrying = $state(false);
  let readCurrent: () => boolean = () => false;
  async function readItem(detailPath: `/api/${string}`, current: () => boolean): Promise<boolean> {
    const g = await read<{ investigation: InvestigationDetail }>(detailPath);
    if (!current()) return false;
    if (g.ok) {
      item = g.data.investigation;
      itemProblem = null;
      return true;
    }
    const retry = retryText(g.retryAt);
    itemProblem = `The investigation could not be read, and a bundle holds its run read's facts. ${FAILURES[g.code]}${retry ? ` ${retry}` : ""}`;
    return false;
  }
  async function retryItem() {
    if (itemRetrying) return;
    itemRetrying = true;
    const ok = await readItem(`/api/investigations/${id}`, readCurrent);
    itemRetrying = false;
    if (!ok) return;
    await tick();
    bundleHeading?.focus({ preventScroll: true });
  }

  const github = $derived(item?.github ?? null);
  const job = $derived(github?.jobs.find((j) => j.id === jobId) ?? null);
  const jobName = $derived(job?.name ?? `Job ${jobId}`);
  const receipt = $derived(item?.logs.find((l) => l.jobId === jobId) ?? null);
  const stillFailed = $derived(job !== null && job.conclusion === "failure" && job.status === "completed");
  // Codes after which asking again cannot help.
  const final = new Set<Failure>(["log-gone", "log-not-found", "private-repository", "github-not-found", "job-not-failed", "run-not-read", "not-found"]);

  const extentText = $derived.by(() => {
    if (!log) return "";
    const got = log.bytes.byteLength;
    const declared = log.declaredBytes;
    if (log.extent === "complete") return `Complete. The log's host declared ${bytesText(declared ?? got)}, and all of them arrived.`;
    if (log.extent === "prefix")
      return `Only the first ${bytesText(LIMITS.logBytesMax)}. The log is longer than this site passes on${declared === null ? "" : ` (its host declared ${bytesText(declared)})`}, so the rest was not downloaded, and the end of the job's output is not here.`;
    if (declared !== null && declared !== got) return `Possibly incomplete: the log's host declared ${bytesText(declared)}, and ${bytesText(got)} arrived.`;
    const why = declared === null ? "the log's host declared no length" : "its end could not be confirmed";
    return `Possibly incomplete: ${why}, so whether every byte arrived cannot be checked.`;
  });
  const extentShort = $derived(!log ? "" : log.extent === "complete" ? "complete" : log.extent === "prefix" ? "only its first part" : "possibly incomplete");
  const shaMatches = $derived(typeof localSha === "string" && log !== null && localSha === log.sha256);
  const shaDiffers = $derived(typeof localSha === "string" && log !== null && localSha !== log.sha256);

  // Each marker by the text it matches, not by the tool that may have
  // printed it: "FAIL " starts a Go test failure, and a Jest one too.
  const MARKER_TEXT: Record<MarkerSummary["marker"], string> = {
    gha_error: "Lines holding ##[error]",
    npm_error: "Lines starting npm ERR! or npm error",
    go_test_fail: "Lines starting FAIL or --- FAIL:",
    pytest_failed: "Lines starting FAILED",
    python_traceback: "Lines starting Traceback (most recent call last):",
    go_panic: "Lines starting panic:",
    error_line: "Lines starting Error: or a name ending in Error:, such as TypeError:",
    timeout: "Lines saying timed out, Timed out or TimeoutError",
    failed_count: "Lines with a count of failures, such as 3 failed",
    nonzero_exit: "Lines saying Process completed with exit code N, N not 0",
    step_header: "Lines shaped like a step's start, ##[group]Run …",
  };
  const SHORT: Record<MarkerSummary["marker"], string> = {
    gha_error: "##[error] line",
    npm_error: "npm error line",
    go_test_fail: "FAIL line",
    pytest_failed: "FAILED line",
    python_traceback: "traceback",
    go_panic: "panic",
    error_line: "error message",
    timeout: "timeout",
    failed_count: "failure count",
    nonzero_exit: "non-zero exit code",
    step_header: "step start",
  };
  const shapes = (l: LogLine) => [...l.markers.map((m) => SHORT[m]), ...(l.exitCode === null ? [] : [SHORT.nonzero_exit])];
  // What a screen reader hears before a line's text: its error shapes, and
  // that it starts a step, which the page shows only with a rule.
  const label = (l: LogLine, marks: string[]) => [...(l.stepHeader ? [SHORT.step_header] : []), ...marks];
  const errorKinds = $derived(summary.filter((s) => s.marker !== "step_header"));
  const steps = $derived(summary.find((s) => s.marker === "step_header") ?? null);
  // Every line that looks like an error, in order, for the buttons beside
  // the log that go from one to the next.
  const hitLines = $derived(lines.filter((l) => shapes(l).length > 0).map((l) => l.n));

  // Where there is room the matches stay beside the lines; on a narrower
  // screen they fold into one line above them, so that the log starts near
  // the top of the screen.
  const wideQuery = typeof matchMedia === "function" ? matchMedia("(min-width: 1000px)") : null;
  let wide = $state(wideQuery?.matches ?? true);
  $effect(() => {
    if (!wideQuery) return;
    const on = (e: MediaQueryListEvent) => (wide = e.matches);
    wideQuery.addEventListener("change", on);
    return () => wideQuery.removeEventListener("change", on);
  });

  // The lines are shown a thousand at a time.
  const PAGE = 1000;
  let page = $state(0);
  let target = $state<number | null>(null);
  let gotoText = $state("");
  let gotoProblem = $state("");
  let showTimes = $state(false);
  let wrapLines = $state(true);
  let viewer = $state<HTMLElement | null>(null);
  const pages = $derived(Math.max(1, Math.ceil(lines.length / PAGE)));
  const first = $derived(lines.length === 0 ? 0 : page * PAGE + 1);
  const last = $derived(Math.min(lines.length, (page + 1) * PAGE));
  const shown = $derived(lines.slice(page * PAGE, (page + 1) * PAGE));
  // Room for the longest line number, written as the rest of the page
  // writes numbers, with commas.
  const numberWidth = $derived(`${Math.max(7, lines.length.toLocaleString("en").length + 1)}ch`);

  // Where the error buttons count from: the line last gone to, or, once the
  // reader has scrolled the lines, the line in the middle of the region;
  // null for the start of the lines shown. ownTop is the scroll position the
  // page itself last set, whose scroll event is not the reader's.
  let here = $state<number | null>(null);
  let ownTop: number | null = null;
  // The button in the bundle's lists that the last jump came from, for the
  // way back to it.
  let cameFrom = $state<HTMLElement | null>(null);

  // go shows line n in the middle of the lines region. A jump from a list
  // moves focus to the line; a step from the error buttons leaves focus on
  // the button, so that pressing it again goes on.
  async function go(n: number, how: { focus?: boolean; from?: HTMLElement } = {}) {
    if (!Number.isSafeInteger(n) || n < 1 || n > lines.length) {
      gotoProblem = `Give a line number from 1 to ${lines.length.toLocaleString("en")}.`;
      return;
    }
    gotoProblem = "";
    page = Math.floor((n - 1) / PAGE);
    target = n;
    here = n;
    if (how.from) cameFrom = how.from;
    await tick();
    const row = viewer?.querySelector<HTMLElement>(`[data-n="${n}"]`);
    if (!row || !viewer) return;
    // The line to the middle of the lines region, and the region into the
    // window with as little scrolling as it takes, so that the list of
    // matches beside or above it stays where it was.
    viewer.scrollTop = Math.max(0, row.offsetTop - Math.max(0, (viewer.clientHeight - row.offsetHeight) / 2));
    ownTop = viewer.scrollTop;
    viewer.scrollIntoView({ block: "nearest" });
    if (how.focus !== false) row.focus({ preventScroll: true });
  }
  async function turn(to: number) {
    if (to < 0 || to >= pages) return;
    page = to;
    target = null;
    here = null;
    await tick();
    if (viewer) {
      viewer.scrollTop = 0;
      ownTop = 0;
    }
    announce(`Lines ${first.toLocaleString("en")} to ${last.toLocaleString("en")}.`);
  }
  function submitGoto(e: SubmitEvent) {
    e.preventDefault();
    const t = gotoText.trim().replace(/,/g, "");
    void go(/^[0-9]{1,8}$/.test(t) ? Number(t) : NaN);
  }
  // The reader's own scrolling of the lines moves where the error buttons
  // count from, once a frame at most.
  let scrollQueued = false;
  function viewerScrolled() {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      if (!viewer) return;
      if (ownTop !== null && Math.abs(viewer.scrollTop - ownTop) < 1) return;
      ownTop = null;
      here = middleLine(viewer);
    });
  }
  // The number of the line at the middle of the lines region: the rows are
  // in order, so a binary search by their offsets finds it.
  function middleLine(v: HTMLElement): number | null {
    const rows = v.children;
    const middle = v.scrollTop + v.clientHeight / 2;
    let lo = 0;
    let hi = rows.length - 1;
    let found = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if ((rows[m] as HTMLElement).offsetTop <= middle) {
        found = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    const n = found < 0 ? NaN : Number((rows[found] as HTMLElement).dataset.n);
    return Number.isSafeInteger(n) ? n : null;
  }
  // The line that looks like an error after (or before) that place, or else
  // after the start of the lines shown.
  const hitAfter = $derived(hitLines.find((n) => n > (here ?? first - 1)) ?? null);
  const hitBefore = $derived.by(() => {
    const from = here ?? first;
    let found: number | null = null;
    for (const n of hitLines) {
      if (n >= from) break;
      found = n;
    }
    return found;
  });
  // A step from the error buttons: focus stays on the button, and the line
  // reached is said by its number and what it looks like, not its text.
  async function step(n: number | null) {
    if (n === null) return;
    await go(n, { focus: false });
    const l = lines[n - 1];
    if (l) announce(`Line ${n.toLocaleString("en")}: ${label(l, shapes(l)).join(", ")}.`);
  }
  function backToBundle() {
    const from = cameFrom;
    cameFrom = null;
    if (!from?.isConnected) return;
    from.scrollIntoView({ block: "center" });
    from.focus({ preventScroll: true });
  }

  // The bundle of this log (lib/evidence.ts): none until asked for. It is
  // built from the investigation's run read and the bytes received, in a
  // thread of its own, and kept only here, as the text is; its download is
  // a blob address of this page, given up with the bundle.
  let building = $state(false);
  let outcome = $state.raw<Outcome | null>(null);
  let bundleUrl = $state<string | null>(null);
  let bundleCard = $state<HTMLElement | null>(null);
  let bundleHeading = $state<HTMLElement | null>(null);
  let stopBuild: AbortController | null = null;
  // Why no bundle can be asked for yet, if one cannot.
  const bundleBlock = $derived.by(() => {
    if (!log) return null;
    if (shaDiffers) return "The bytes in this tab do not have the SHA-256 the server computed for them, so no bundle is made of them. Get the log again.";
    if (item === null) return itemProblem === null ? "Waiting for the investigation's run read, whose facts the bundle holds…" : null;
    if (github?.event && github.event !== "push") return `This run was triggered by ${github.event}, not by a push. Bundle v2 takes push runs only, so no bundle is made of it.`;
    const r = readiness(item, log, new Date());
    if (r.ok) return null;
    if (r.why === "no-read") return "The bundle holds the run's facts from the investigation's run read, and there is none. Read the run on the investigation page first.";
    if (r.why === "no-job") return "The run read does not list this job as a completed, failed job, so no bundle is made of its log.";
    return "This investigation's run read was kept before the site stored the repository's and the workflow's IDs, which a bundle needs. Read the run again on the investigation page, then get the log again.";
  });
  function dropBundle() {
    stopBuild?.abort();
    stopBuild = null;
    building = false;
    if (bundleUrl) URL.revokeObjectURL(bundleUrl);
    bundleUrl = null;
    outcome = null;
    cameFrom = null;
  }
  onDestroy(dropBundle);
  // While it builds, the card's status line says so (the one message); then
  // focus moves to the card's heading, from which the result reads on, and a
  // failure is an alert.
  async function makeBundle() {
    if (!log || !item || building || bundleBlock !== null) return;
    const r = readiness(item, log, new Date());
    if (!r.ok) return;
    dropBundle();
    const stop = new AbortController();
    stopBuild = stop;
    building = true;
    const out = await buildBundle(r.read, log.bytes, lines.length, stop.signal);
    // Dropped meanwhile: the page was put away, or a new build began.
    if (stopBuild !== stop) return;
    stopBuild = null;
    building = false;
    if (out.kind === "stopped") return;
    outcome = out;
    if (out.kind === "built") bundleUrl = URL.createObjectURL(new Blob([out.bundle.bytes], { type: "application/json" }));
    await tick();
    bundleHeading?.focus({ preventScroll: true });
  }
  // From the top of the page to the bundle's card, which is below the log.
  function toBundle() {
    bundleCard?.scrollIntoView({ block: "start" });
    bundleHeading?.focus({ preventScroll: true });
  }

  // Words for what a bundle records.
  const REASON: Record<OmittedReason, string> = {
    outside_selected_span: "not selected",
    line_too_long: "selected, but over 2,048 bytes",
    line_limit: "selected, but over the bundle's budget",
    redacted: "withheld whole by redaction: a private-key block, or a line whose escapes or quoting could hide a secret",
  };
  const KIND: Record<string, string> = { job_log: "the job's log", workflow_file: "the workflow file", manifest: "the package manifest", lockfile: "the lockfile" };
  const MISSING: Record<string, string> = {
    not_collected: "not collected, as this site does not read them",
    expired: "expired",
    not_found: "not found",
    too_large: "too large",
    limit_reached: "over a limit",
    access_denied: "access denied",
    transfer_failed: "the transfer failed",
    redirect_rejected: "its address was refused",
  };
  // The sources not in a bundle, as sentences: those missing for the same
  // reason together.
  const missingText = (missing: { kind: string; reason: string }[]) => {
    const by = new Map<string, string[]>();
    for (const m of missing) by.set(m.reason, [...(by.get(m.reason) ?? []), KIND[m.kind] ?? m.kind]);
    return [...by]
      .map(([reason, kinds]) => {
        const names = kinds.length === 1 ? kinds[0] : `${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)}`;
        const why = (MISSING[reason] ?? reason).replace(" them", kinds.length === 1 ? " it" : " them");
        return `${names.charAt(0).toUpperCase()}${names.slice(1)}: ${why}.`;
      })
      .join(" ");
  };
  // A bundle member the contract refused, by its JSON Pointer.
  const MEMBER: Record<string, string> = {
    "/runs/0/event": "the run's trigger (bundle v2 takes push runs only)",
    "/runs/0/branch": "the run's branch",
    "/runs/0/head_sha": "the run's commit",
    "/runs/0/run_attempt": "the run's attempt",
    "/runs/0/attempt_started_at": "when the attempt started",
    "/runs/0/repository/id": "the repository's ID",
    "/runs/0/repository/full_name": "the repository's name",
    "/runs/0/workflow/id": "the workflow's ID",
    "/runs/0/workflow/path": "the workflow file's path",
    "/runs/0/job/name": "the job's name",
    "/runs/0/job/started_at": "when the job started",
    "/runs/0/job/completed_at": "when the job finished",
    "/sources/0/extent": "whether the log arrived complete",
  };
  const failureText = (o: Outcome): string => {
    if (o.kind === "unavailable")
      return "The bundle producer could not be loaded in this tab, so no bundle was made. Try again. If it fails again, this site may have changed since the page was opened: reload the page and get the log again. If that fails too, this browser may not run the producer.";
    if (o.kind === "disagree") return `No bundle is shown: the page's own check of it failed. ${o.detail}`;
    if (o.kind !== "refused") return "";
    const r = o.refusal;
    if (r.code === "bytes_mismatch") return "The bytes in this tab are not the size and SHA-256 that the server reported for them, so no bundle was made. Get the log again.";
    if (r.code === "job_not_failed") return "The run read does not say that this job finished and failed, so no bundle was made.";
    if (r.code === "range_limit") return "The lines left out of the bundle need more than its 501 omitted ranges, so no bundle was made.";
    if (r.code === "not_representable")
      return `Bundle v2 cannot hold ${MEMBER[r.pointer] ?? "one of the run read's facts"} as the run read has it: GitHub did not give it, or it is in a form the contract does not take, such as a name shown with a code point in place of an invisible character. No bundle was made.`;
    return "The bundle producer could not build a bundle from this page's request. That is a fault of this site, not of the log. No bundle was made.";
  };
  const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

  // A page the browser keeps for Back and Forward (the back/forward cache)
  // keeps its memory, so the log is dropped as the page is put away; coming
  // back, the page says that it was not kept.
  function pagehide(e: PageTransitionEvent) {
    if (!e.persisted || log === null) return;
    flushSync(() => {
      dropBundle();
      log = null;
      lines = [];
      summary = [];
      localSha = undefined;
      phase = "not-kept";
    });
  }
</script>

<svelte:window onpagehide={pagehide} />

{#if me && !me.signedIn}
  <div class="wrap">
    <h1>Job log</h1>
    <p class="note">Sign in to open your investigations.</p>
    <div class="actions"><a class="btn btn-primary" href="#account">Sign in</a></div>
  </div>
{:else if phase === "receiving"}
  <div class="wrap">
    <p class="eyebrow">Job log</p>
    <h1>Receiving the log</h1>
    <p class="status" role="status">Asking GitHub for job {jobId}'s log, and downloading it. This can take a few seconds.</p>
  </div>
{:else if phase !== "shown" || !log}
  <div class="wrap page">
    <a class="back" href={`#investigations/${id}`}><span aria-hidden="true">←</span>The investigation</a>
    <p class="eyebrow">Job log</p>
    <h1>{jobName}</h1>
    {#if phase === "not-kept"}
      <p class="calm" role="status">
        No log is waiting for this page. A log's text is kept only on the page that received it, until you leave that page, reload it or close it; get it again
        to see it.
      </p>
    {:else if failed}
      <p class="problem" role="alert">{failed.text} No log was received.</p>
    {/if}
    {#if receipt}
      <p class="fine">
        Last received by the server {moment(receipt.receivedAt)}: {bytesText(receipt.bytes)}, SHA-256 <code class="sha">{receipt.sha256}</code>. The text was not kept.
      </p>
    {/if}
    <div class="actions">
      {#if stillFailed && !(failed && final.has(failed.code))}
        <a class="btn btn-primary" href={authorizeLogPath(id, jobId)}>{phase === "not-kept" ? "Get the log again" : "Try again"}</a>
      {/if}
      <a class="btn btn-quiet" href={`#investigations/${id}`}>Back to the investigation</a>
    </div>
  </div>
{:else}
  <div class="wrap page">
    <!-- The bundle's card is below the log, far down on a phone; a hash
         link would be taken as a page address here, so it is a button. -->
    <div class="page-links">
      <a class="back" href={`#investigations/${id}`}><span aria-hidden="true">←</span>The investigation</a>
      <button class="back to-bundle" type="button" onclick={toBundle}><span class="visually-hidden">Go to{" "}</span>The bundle<span aria-hidden="true">↓</span></button>
    </div>
    <p class="eyebrow">Job log, as received</p>
    <h1>{jobName}</h1>
    {#if item}
      <p class="where">{item.run.owner}/{item.run.repo} · run {item.run.runId}{github ? ` · attempt ${github.attempt}` : ""} · job {jobId}</p>
    {/if}
    <ul class="chips" role="list" aria-label="What this text is">
      <li class="chip">Raw text, not an evidence bundle</li>
      <li class="chip warn">Not redacted</li>
      <li class="chip">Kept on this page only</li>
    </ul>

    {#if shaDiffers}
      <p class="problem" role="alert">The bytes in this tab do not have the SHA-256 the server computed for them. Do not rely on this text; get the log again.</p>
    {/if}
    {#if log.extent !== "complete"}
      <p class="calm">
        {extentText}{lines.length > 0
          ? ` Line ${lines.length.toLocaleString("en")}, the last here, may be cut short, so what it shows and matches may differ from the full line.`
          : ""}
      </p>
    {/if}
    <p class="summary">
      {bytesText(log.bytes.byteLength)}, {extentShort}, {lines.length.toLocaleString("en")} line{lines.length === 1 ? "" : "s"}. {localSha === undefined
        ? "Checking its SHA-256 in this tab…"
        : localSha === null
          ? "This browser cannot check its SHA-256."
          : shaMatches
            ? "Its SHA-256 was checked again in this tab."
            : "Its SHA-256 differs in this tab."}<span class="wide-only">{" "}Below the log: an evidence bundle of it, made and checked when you ask, and where it came from.</span>
    </p>

    {#snippet shapesBody()}
      <p class="fine">Every line, checked against the fixed text patterns of Aftergreen's offline inspection. A match says what a line looks like, not why the job failed.</p>
      {#if errorKinds.length === 0}
        <p>No line matches any of the error patterns.</p>
      {:else}
        <ul class="shapes" role="list">
          {#each errorKinds as s (s.marker)}
            <li>
              <span class="what">{MARKER_TEXT[s.marker]}</span>
              <span class="count">{s.count.toLocaleString("en")} line{s.count === 1 ? "" : "s"}</span>
              <span class="jumps">
                {#each s.lines as n (n)}<button class="jump" onclick={() => go(n)}>line {n.toLocaleString("en")}</button>{/each}
                {#if s.count > s.lines.length}<span class="more">and {(s.count - s.lines.length).toLocaleString("en")} more</span>{/if}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    {/snippet}

    <div class="reading">
      {#if wide}
        <section class="card shapes-card" aria-labelledby="shapes-h">
          <h2 id="shapes-h">Lines that look like errors</h2>
          {@render shapesBody()}
        </section>
      {:else}
        <!-- Folded on a narrower screen: its summary still says how many
             lines look like errors, and the buttons above the log go from
             one to the next. -->
        <details class="card shapes-card folded">
          <summary
            ><span class="fold-h" id="shapes-h">Lines that look like errors</span><span class="count"
              >{hitLines.length === 0 ? "none" : plural(hitLines.length, "line")}</span
            ></summary
          >
          {@render shapesBody()}
        </details>
      {/if}

      <section class="card viewer-card" aria-labelledby="text-h">
        <div class="viewer-head">
          <h2 id="text-h">The log</h2>
          <p class="range">
            {lines.length === 0 ? "No lines: the log is empty." : `Lines ${first.toLocaleString("en")} to ${last.toLocaleString("en")} of ${lines.length.toLocaleString("en")}`}
          </p>
        </div>
        {#if lines.length > 0}
          <div class="tools">
            <form class="goto" autocomplete="off" onsubmit={submitGoto}>
              <label for="goto-line">Go to line</label>
              <input id="goto-line" type="text" inputmode="numeric" spellcheck="false" autocomplete="off" bind:value={gotoText} aria-describedby="goto-problem" />
              <button class="btn btn-quiet small" type="submit">Go</button>
              <span class="status" id="goto-problem" role="status">{gotoProblem}</span>
            </form>
            <label class="toggle"><input type="checkbox" autocomplete="off" bind:checked={showTimes} />Times</label>
            <label class="toggle"><input type="checkbox" autocomplete="off" bind:checked={wrapLines} /><span>Wrap<span class="wide-only">{" "}long lines</span></span></label>
            {#if hitLines.length > 0}
              <!-- aria-disabled, not disabled: a button keeps focus when it
                   can go no further. -->
              <span class="turns hits">
                <button class="btn btn-quiet small" aria-disabled={hitBefore === null ? "true" : undefined} onclick={() => step(hitBefore)}
                  ><span>Previous error<span class="wide-only">{" "}line</span></span></button
                >
                <button class="btn btn-quiet small" aria-disabled={hitAfter === null ? "true" : undefined} onclick={() => step(hitAfter)}
                  ><span>Next error<span class="wide-only">{" "}line</span></span></button
                >
              </span>
            {/if}
            {#if cameFrom}
              <button class="btn btn-quiet small" onclick={backToBundle}>Back to the bundle</button>
            {/if}
          </div>
          <!-- tabindex: the text scrolls inside this region, so it can be
               scrolled from the keyboard. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="viewer"
            class:nowrap={!wrapLines}
            class:times={showTimes}
            style:--nw={numberWidth}
            bind:this={viewer}
            onscroll={viewerScrolled}
            tabindex="0"
            role="region"
            aria-labelledby="text-h"
          >
            {#each shown as l (l.n)}
              {@const marks = shapes(l)}
              {@const heard = label(l, marks)}
              <div class="row" class:hit={marks.length > 0} class:step={l.stepHeader} class:target={target === l.n} data-n={l.n} tabindex={target === l.n ? -1 : undefined}>
                <span class="n">{l.n.toLocaleString("en")}</span>
                {#if showTimes}<span class="t">{l.timestamp ?? ""}</span>{/if}
                <span class="b"
                  >{#if heard.length > 0}<span class="visually-hidden">{`${heard.join(", ")}: `}</span>{/if}{#each displayParts(l.body) as part, i (i)}{#if "codePoint" in part}<span
                        class="cp">{part.codePoint}</span
                      >{:else}{part.text}{/if}{/each}</span
                >
              </div>
            {/each}
          </div>
          {#if pages > 1}
            <!-- aria-disabled, not disabled: the button keeps focus when it
                 reaches the first or last lines. -->
            <span class="turns">
              <button class="btn btn-quiet small" aria-disabled={page === 0 ? "true" : undefined} onclick={() => turn(page - 1)}>Earlier lines</button>
              <button class="btn btn-quiet small" aria-disabled={page >= pages - 1 ? "true" : undefined} onclick={() => turn(page + 1)}>Later lines</button>
            </span>
          {/if}
          {#if steps}
            <p class="fine">{MARKER_TEXT.step_header}: {steps.count.toLocaleString("en")}, each marked in the text with a rule above it.</p>
          {/if}
        {/if}
      </section>
    </div>

    <section class="card bundle-card" aria-labelledby="bundle-h" bind:this={bundleCard}>
      <h2 id="bundle-h" tabindex="-1" bind:this={bundleHeading}>An evidence bundle of this log</h2>
      {#if outcome?.kind === "built" && bundleUrl}
        {@const b = outcome.bundle}
        <ul class="chips" role="list" aria-label="What this bundle is">
          <li class="chip ok">Evidence bundle v2, checked</li>
          <li class="chip">Redacted by Aftergreen's rules</li>
          <li class="chip">Kept on this page only</li>
        </ul>
        <p>
          Built in this tab by Aftergreen's bundle producer, and accepted by both of the contract's validators, written apart in Go and in TypeScript, with the
          same evidence digest; and it is of this read: the same run, job and log bytes, and the same number of lines as this page. None of the log or the bundle
          left this tab to build it.
        </p>
        <dl>
          <dt>Contract</dt>
          <dd><code>aftergreen.bundle.v2</code>: a read made with your GitHub authorization, its log relayed by this site's server</dd>
          <dt>Evidence digest</dt>
          <dd>
            <code class="sha">{b.digest}</code>
            <span class="check">A SHA-256 of everything the bundle records except its ID and when it was made. The bundle states it, and both validators computed it again and got the same.</span>
          </dd>
          <dt>The log</dt>
          <dd>
            {plural(b.lineCount, "line")}, {b.extent === "complete" ? "complete" : b.extent === "prefix" ? "only its first part" : "possibly incomplete"}: the bytes
            the server received, by their size and SHA-256, given below
          </dd>
          <dt>Included</dt>
          <dd>{plural(b.lines.length, "line")}, selected around the failure and from the log's start and end, numbered as in the log, cleaned and redacted</dd>
          <dt>Left out</dt>
          <dd>
            {#each Object.entries(b.omittedLines).filter(([, n]) => n > 0) as [reason, n], i (reason)}{i > 0 ? "; " : ""}{plural(n, "line")}
              {REASON[reason as OmittedReason]}{/each}{Object.values(b.omittedLines).every((n) => n === 0) ? "none" : ""}
          </dd>
          <dt>Redacted</dt>
          <dd>
            {b.redactions === 0
              ? "Nothing in the lines included"
              : `${plural(b.redactions, "replacement")} in the lines included${Object.keys(b.byRule).length > 0 ? `, by rule: ${Object.entries(b.byRule).map(([rule, n]) => `${rule} ${n}`).join(", ")}` : ""}`}
          </dd>
          <dt>Not in it</dt>
          <dd>
            {missingText(b.missing)} So the commit that was checked out and the job's matrix values are not resolved{b.checkout.startsWith("unresolved")
              ? ", which needs the workflow file"
              : ` (${b.checkout})`}, and the runner's system and labels are not known{b.labels.length === 0 ? ": the site does not keep a job's labels" : ""}.
          </dd>
        </dl>
        <details class="sub">
          <summary>The {plural(b.lines.length, "line")} included</summary>
          <ol class="kept" role="list">
            {#each b.lines as l (l.n)}
              {@const printed = lines[l.n - 1]?.body.includes("[REDACTED:") ?? false}
              <li>
                <button class="jump" onclick={(e) => go(l.n, { from: e.currentTarget })}
                  >line {l.n.toLocaleString("en")}<span class="visually-hidden">{" "}in the log</span></button
                >
                <span class="kept-text"
                  >{#each bundleTextParts(l.text, printed) as part, i (i)}{#if "stamp" in part}<span class="stamp">{part.stamp}</span>{:else if "marker" in part}<span
                        class="redacted">{part.marker}</span
                      >{:else if "codePoint" in part}<span class="cp">{part.codePoint}</span>{:else}{part.text}{/if}{/each}</span
                >
                {#if printed}
                  <span class="printed">The log itself has “[REDACTED:” on this line, so no marker on it is shown as Aftergreen's.</span>
                {/if}
              </li>
            {/each}
          </ol>
        </details>
        <details class="sub">
          <summary>The {plural(b.omitted.length, "range")} left out</summary>
          <ul class="ranges" role="list">
            {#each b.omitted as o (o.start)}
              <li>
                <button class="jump" onclick={(e) => go(o.start, { from: e.currentTarget })}
                  >line{o.end > o.start ? "s" : ""}
                  {o.start.toLocaleString("en")}{o.end > o.start ? ` to ${o.end.toLocaleString("en")}` : ""}<span class="visually-hidden">{" "}in the log</span></button
                >
                <span>{REASON[o.reason as OmittedReason] ?? o.reason}</span>
              </li>
            {/each}
          </ul>
        </details>
        {#if b.notes.length > 0}
          <details class="sub">
            <summary>What the producer could not establish ({b.notes.length})</summary>
            <ul class="notes">
              {#each b.notes as note, i (i)}<li>{note}</li>{/each}
            </ul>
          </details>
        {/if}
        <p class="calm">
          Read the included lines before you share the file. Aftergreen's rules replace text of the shapes they know: private keys; GitHub, npm and Slack tokens,
          AWS key IDs and JSON web tokens; Authorization credentials; passwords and query strings in URLs; e-mail addresses; and values assigned to names such as
          password, secret or token. A secret of any other shape stays as the job printed it.
        </p>
        <div class="actions">
          <a class="btn btn-primary" href={bundleUrl} download={b.fileName}>Download the bundle</a>
          <span class="fine">{b.fileName}, {bytesText(b.bytes.byteLength)} of JSON. Your browser saves it where it saves downloads.</span>
        </div>
        <p class="fine">
          What it still needs: this is the failed run only. Comparing needs a baseline, a passing push run of the same workflow, repository and branch, captured
          as a success artifact of its own, which this site does not capture yet; source context needs the workflow file, manifest and lockfile at both runs'
          commits, which it does not read. Aftergreen's offline stages read bundle v1 only, so none of them reads this bundle yet. It names no cause and answers no
          question.
        </p>
      {:else}
        <p>
          A bundle is Aftergreen's checked record of this read: the run's facts, and the log's lines numbered as received, cleaned, redacted by Aftergreen's rules
          and selected around the failure and from the log's start and end, with every line left out accounted for by its reason and every source not read listed
          as missing. It is built in this tab by the same Go code as Aftergreen's command-line collector, then checked by the contract's two validators. None of the
          log leaves this tab: it fetches only the producer's own files from this site.
        </p>
        {#if outcome && outcome.kind !== "built"}
          <p class="problem" role="alert">{failureText(outcome)}</p>
          {#if outcome.kind === "refused" && outcome.refusal.pointer}
            <p class="fine">The member refused: <code>{outcome.refusal.pointer}</code>.</p>
          {/if}
        {/if}
        <!-- A refusal, or a bundle the page's own check refused, would only
             repeat for the same log: only a producer that could not be
             loaded is offered again. -->
        {#if bundleBlock}
          <p class="calm">{bundleBlock}</p>
        {:else if item === null && itemProblem !== null}
          <p class="problem" role="alert">{itemProblem}</p>
          <div class="actions">
            <button class="btn btn-primary" aria-disabled={itemRetrying ? "true" : undefined} onclick={retryItem}
              >{itemRetrying ? "Reading the investigation…" : "Read the investigation again"}</button
            >
          </div>
        {:else if !outcome || outcome.kind === "unavailable"}
          <div class="actions">
            <button class="btn btn-primary" aria-disabled={building ? "true" : undefined} onclick={makeBundle}
              >{building ? "Building the bundle…" : outcome ? "Try again" : "Build the bundle"}</button
            >
          </div>
        {/if}
        <p class="status" role="status">{building ? "Building the bundle in this tab. A long log takes longer, and a slower device more so." : ""}</p>
      {/if}
    </section>

    <section class="card" aria-labelledby="source-h">
      <h2 id="source-h">Where this text came from</h2>
      <dl>
        <dt>Source</dt>
        <dd>The GitHub Actions log of {jobName} (job {jobId}){item ? `, run ${item.run.runId}` : ""}{github ? `, attempt ${github.attempt}` : ""}{item ? `, in ${item.run.owner}/${item.run.repo}` : ""}</dd>
        <dt>Received</dt>
        <dd>{moment(log.receivedAt)}, by this site's server, from <code>{log.host}</code>, the address GitHub's log link gave</dd>
        <dt>Size</dt>
        <dd>{bytesText(log.bytes.byteLength)}</dd>
        <dt>Complete</dt>
        <dd>{extentText}</dd>
        <dt>SHA-256</dt>
        <dd>
          <code class="sha">{log.sha256}</code>
          <span class="check">{localSha === undefined ? "Checking in this tab…" : localSha === null ? "Computed by the server; this browser cannot check it." : shaMatches ? "Computed by the server, and again in this tab: they match." : "Computed again in this tab: it differs."}</span>
        </dd>
        <dt>Lines</dt>
        <dd>{lines.length.toLocaleString("en")}, numbered from 1, with a new line at each line feed</dd>
        <dt>Token</dt>
        <dd>
          {log.tokenRevoked
            ? "GitHub confirmed that it revoked the token used for this read, which the download did not need. The server kept no copy of it."
            : "GitHub did not confirm that it revoked the token used for this read. The server kept no copy of it; to end it for certain, revoke Aftergreen in your GitHub settings, under Applications."}
        </dd>
        <dt>Kept</dt>
        <dd>
          The text only on this page, until you leave it, reload it or close it. The server kept the size, SHA-256, whether it arrived complete, the size the host
          declared, and when.
        </dd>
      </dl>
      <p class="fine">
        Shown cleaned: terminal escape sequences, such as colours, and other control characters are removed, and bytes that are not valid UTF-8 are shown as
        U+FFFD, the replacement character. Sizes and the SHA-256 are of the bytes as received.
      </p>
      <p class="fine">
        Characters that are invisible or change the direction of the text are shown by their code points, boxed, <span class="cp">U+202E</span> for one, instead of
        being applied. The box is this page's; it is not in the log.
      </p>
      <p class="fine">
        Not redacted. GitHub tries to mask the secrets a job was given, which is not guaranteed; everything else the job printed appears here as GitHub stored it.
        Take care where you copy it.
      </p>
    </section>

    <NotYet event={github?.event ?? null} />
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
  .summary {
    font-size: 15px;
    line-height: 1.55;
    color: var(--ink-2);
  }
  /* The matches and the lines, side by side where there is room, with the
     matches staying in view while the lines scroll; else one above the
     other. */
  .page > .reading {
    width: 100%;
    max-width: 100%;
    display: grid;
    gap: 18px;
    align-items: start;
  }
  @media (min-width: 1000px) {
    .reading {
      grid-template-columns: minmax(260px, 320px) minmax(0, 1fr);
    }
    .shapes-card {
      position: sticky;
      top: 80px;
      max-height: calc(100vh - 96px);
      overflow: auto;
    }
  }
  .wrap.page h1 {
    margin-bottom: 0;
  }
  .page > .page-links {
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 4px 18px;
  }
  .to-bundle {
    font-family: inherit;
    font-size: inherit;
    cursor: pointer;
  }
  @media (hover: hover) {
    .to-bundle:hover {
      color: var(--ink);
    }
  }
  .where {
    font: 500 14px/1.5 var(--font-mono);
    color: var(--ink-2);
    overflow-wrap: anywhere;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    list-style: none;
    margin: 0;
    padding: 0;
  }
  /* Labels, not filters: square, in the text face. */
  .chips .chip {
    border-radius: 5px;
    font: 500 13px/1.4 var(--font-ui);
    background: var(--surface);
  }
  .chips .chip.warn {
    color: var(--coral-ink);
    border-color: color-mix(in oklab, var(--coral) 55%, var(--rule));
    font-weight: 650;
  }
  .sha {
    overflow-wrap: anywhere;
    font-size: 12.5px;
  }
  .check {
    display: block;
    color: var(--ink-2);
    font-size: 14px;
    margin-top: 2px;
  }
  .shapes {
    list-style: none;
    margin: 12px 0 4px;
    padding: 0;
    display: grid;
    gap: 12px;
  }
  .shapes li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 4px 14px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--rule-2);
  }
  .what {
    font-size: 15.5px;
    line-height: 1.45;
    font-weight: 560;
    overflow-wrap: anywhere;
  }
  .count {
    color: var(--ink-2);
    font-size: 14px;
    white-space: nowrap;
  }
  .jumps {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .jump {
    min-height: 34px;
    padding: 0 11px;
    border-radius: 999px;
    border: 1px solid var(--rule);
    background: var(--raise);
    font: 500 13px/1 var(--font-mono);
    color: var(--ink);
  }
  @media (hover: hover) {
    .jump:hover {
      border-color: var(--ink-3);
    }
  }
  .more {
    font-size: 13.5px;
    color: var(--ink-2);
  }
  .viewer-card {
    display: grid;
    gap: 10px;
  }
  .viewer-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px 16px;
  }
  .range {
    font: 500 13.5px/1.4 var(--font-mono);
    color: var(--ink-2);
  }
  .tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 14px;
  }
  .goto {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  /* .tools: AccountPages' .status rule has this one's specificity and
     comes later. */
  .tools .goto .status {
    color: var(--coral-ink);
  }
  .goto label,
  .toggle {
    font-size: 14px;
    font-weight: 560;
    color: var(--ink-2);
  }
  /* 16px: Safari on iOS zooms into a field with smaller text when it is
     focused. */
  .goto input {
    width: 6em;
    min-height: 38px;
    padding: 0 10px;
    border-radius: var(--radius-s);
    border: 1px solid var(--field-border);
    background: var(--raise);
    font: 500 16px/1 var(--font-mono);
  }
  .toggle {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 38px;
    cursor: pointer;
  }
  .toggle input {
    width: 17px;
    height: 17px;
    margin: 0;
    accent-color: var(--focus);
  }
  .turns {
    display: inline-flex;
    gap: 8px;
  }
  .small {
    min-height: 38px;
    padding: 0 14px;
    font-size: 14px;
  }
  .viewer {
    /* The rows' hidden labels are placed inside the scroller, not on the
       page. */
    position: relative;
    max-height: min(72vh, 860px);
    overflow: auto;
    border-radius: var(--radius-s);
    border: 1px solid var(--rule);
    background: var(--raise);
    padding: 6px 0;
    font: 400 13px/1.6 var(--font-mono);
    color: var(--ink);
    overscroll-behavior: contain;
  }
  .row {
    display: grid;
    grid-template-columns: var(--nw, 7ch) minmax(0, 1fr);
    column-gap: 14px;
    padding: 0 14px 0 0;
    border-left: 3px solid transparent;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .times .row {
    grid-template-columns: var(--nw, 7ch) auto minmax(0, 1fr);
  }
  .nowrap .row {
    grid-template-columns: var(--nw, 7ch) max-content;
    width: max-content;
    min-width: 100%;
    white-space: pre;
    overflow-wrap: normal;
  }
  .nowrap.times .row {
    grid-template-columns: var(--nw, 7ch) auto max-content;
  }
  .row .n {
    text-align: right;
    color: var(--ink-3);
    user-select: none;
    font-variant-numeric: tabular-nums;
  }
  .row .t {
    color: var(--ink-3);
    white-space: nowrap;
  }
  .row .b {
    min-width: 0;
  }
  .row.hit {
    border-left-color: var(--coral);
    background: color-mix(in oklab, var(--coral-wash) 55%, var(--raise));
  }
  .row.hit .n {
    color: var(--coral-ink);
    font-weight: 600;
  }
  .row.step {
    margin-top: 6px;
    border-top: 1px solid var(--rule);
    padding-top: 4px;
    font-weight: 600;
  }
  /* The line jumped to stays tinted, with its number in the focus colour;
     only the focused line has the ring. */
  .row.target {
    background: color-mix(in oklab, var(--focus) 12%, var(--raise));
  }
  .row.target .n {
    color: var(--focus);
    font-weight: 700;
  }
  /* One that looks like an error keeps its wash and border, a little
     deeper. */
  .row.hit.target {
    background: color-mix(in oklab, var(--coral-wash) 60%, color-mix(in oklab, var(--focus) 14%, var(--raise)));
  }
  .row:focus {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .viewer:focus-visible {
    outline-offset: 2px;
  }
  .visually-hidden {
    user-select: none;
  }
  /* A code point shown in place of an invisible character: boxed, so that it
     cannot be taken for the log's own text. */
  .cp {
    display: inline-block;
    font-size: 0.8em;
    line-height: 1.3;
    padding: 0 4px;
    margin: 0 1px;
    border-radius: 4px;
    border: 1px solid var(--rule);
    color: var(--ink-3);
    vertical-align: 0.05em;
    user-select: none;
  }
  /* The matches folded into one line above the log, on a narrower screen:
     what they are and how many, with a chevron that turns when open. */
  .reading .folded.shapes-card {
    padding-block: 0;
  }
  .reading .folded.shapes-card[open] {
    padding-bottom: 18px;
  }
  .folded summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 12px;
    min-height: 50px;
    padding: 10px 0;
    cursor: pointer;
    list-style: none;
  }
  .folded summary::-webkit-details-marker {
    display: none;
  }
  .folded summary::before {
    content: "";
    flex: none;
    width: 7px;
    height: 7px;
    margin: 0 4px 0 2px;
    border-right: 2px solid var(--ink-2);
    border-bottom: 2px solid var(--ink-2);
    transform: rotate(-45deg);
    transition: transform 0.2s var(--ease);
  }
  .folded[open] summary::before {
    transform: rotate(45deg);
  }
  .fold-h {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 560;
    line-height: 1.3;
    color: var(--ink);
  }
  .folded .count {
    margin-left: auto;
  }
  .viewer-card > .turns {
    justify-self: start;
  }
  /* The bundle: calm and opaque like the rest, its lists folded until
     opened. */
  .bundle-card {
    display: grid;
    gap: 12px;
    justify-items: start;
    scroll-margin-top: 84px;
  }
  .bundle-card > :global(*) {
    max-width: 100%;
  }
  .bundle-card > p:not(.fine, .problem, .calm, .status) {
    font-size: 15.5px;
    line-height: 1.6;
    color: var(--ink-2);
    max-width: 72ch;
  }
  .card.bundle-card .actions {
    margin-top: 4px;
    align-items: center;
  }
  .chips .chip.ok {
    color: var(--green-ink);
    border-color: color-mix(in oklab, var(--green) 55%, var(--rule));
    font-weight: 650;
  }
  .sub {
    width: 100%;
    border-top: 1px solid var(--rule-2);
    padding-top: 8px;
  }
  .sub summary {
    display: flex;
    align-items: center;
    min-height: 40px;
    cursor: pointer;
    font-weight: 560;
  }
  .kept,
  .ranges {
    list-style: none;
    margin: 8px 0 4px;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .kept li {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 4px 12px;
    align-items: baseline;
  }
  .kept-text {
    font: 400 13px/1.6 var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .redacted {
    padding: 0 3px;
    border-radius: 4px;
    background: var(--amber-wash);
    color: var(--ink);
  }
  .stamp {
    color: var(--ink-3);
  }
  .printed {
    grid-column: 2;
    font-size: 13.5px;
    line-height: 1.5;
    color: var(--ink-2);
  }
  .ranges li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 12px;
    font-size: 14.5px;
    color: var(--ink-2);
  }
  .notes {
    margin: 8px 0 4px;
    padding-left: 1.2em;
    display: grid;
    gap: 4px;
    font-size: 14.5px;
    line-height: 1.55;
    color: var(--ink-2);
  }
  /* On a touch screen the page scrolls on once the lines reach their end,
     so a swipe on the lines can still move the page. */
  @media (pointer: coarse) {
    .viewer {
      overscroll-behavior: auto;
    }
  }
  @media (max-width: 560px) {
    /* Closer together, so that the log starts near the top of a phone's
       screen. */
    .page {
      gap: 12px;
    }
    .summary {
      font-size: 14.5px;
      line-height: 1.5;
    }
    .chips {
      gap: 6px;
    }
    .chips .chip {
      font-size: 12.5px;
    }
    /* Shorter words for the same controls. */
    .wide-only {
      display: none;
    }
    .small {
      padding: 0 12px;
    }
    /* A kept line's text flows beside its line's button, then under it. */
    .kept li {
      display: flow-root;
    }
    .kept li .jump {
      float: left;
      min-height: 28px;
      margin: 0 10px 2px 0;
      padding: 0 9px;
      font-size: 12.5px;
    }
    .kept-text,
    .printed {
      display: block;
    }
    .row {
      column-gap: 10px;
    }
    .viewer {
      font-size: 12.5px;
      max-height: min(60svh, 520px);
    }
    /* A line's time above its text, which keeps the width. */
    .times .row {
      grid-template-columns: var(--nw, 7ch) minmax(0, 1fr);
    }
    .nowrap.times .row {
      grid-template-columns: var(--nw, 7ch) max-content;
    }
    .times .row .t,
    .times .row .b {
      grid-column: 2;
    }
  }
</style>
