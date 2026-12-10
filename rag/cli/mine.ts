// Mines failed-then-fixed GitHub Actions runs from public repositories: the
// raw material of the failure memory.
//
//   node cli/mine.ts [--repo OWNER/REPO ...] [--max-pairs N] [--max-per-repo N] [--max-requests N]
//     [--max-hidden-checks N] [--created-before] [--survey-only] [--stats-only] [--logdx DIR]
//
// GitHub is read through the GitHub CLI's login: `gh api --method GET PATH`,
// every parameter in PATH's query string, each response streamed to a file.
// Before the first request the core rate limit is checked; mining stops when
// fewer than 500 core requests remain or when --max-requests (4,000) requests
// have been sent, counting every session's requests.
//
// For each repository of the pilot (--repo picks some), the miner lists
// completed push and pull_request runs (up to 1,000 per event), pairs each
// failed run with the next successful run of its group (src/mining.ts), and
// examines pairs, most recent failure first, taking repositories in turn
// until each has --max-per-repo (25) pairs or none left, or --max-pairs
// (300) are kept. A pair is examined in this order, and the first check it
// fails is the one counted:
//   1. kind "fix" (the runs' commits differ): the compare of the failed run's
//      commit with the passing run's must be "ahead", by 1 to 5 commits that
//      change at most 20 files. Kind "rerun" (the same commit) has no compare.
//   2. the failed run's attempt has a job that concluded failure (the first
//      one is the failed job);
//   3. the passing run has a job of that name that concluded success
//      (otherwise job_not_rerun);
//   4. the failed job's log can still be downloaded (otherwise log_gone).
// A kept pair also gets the compare of the last successful run before the
// failure with the failed run (the same limits), when there is one.
// Then the runs whose latest attempt succeeded after an earlier attempt are
// checked, repositories in turn and most recent first: attempt 1's
// conclusion tells a hidden rerun (attempt 1 failed). Pairs stop short of the
// requests those checks need, up to --max-hidden-checks. --survey-only lists
// runs and stops before pairs.
//
// --created-before goes further back than the cached lists. When a
// repository's pairs run out before it has --max-per-repo, the miner lists
// one more window of older runs for the event whose oldest cached run is the
// most recent: up to 1,000 runs created at or before that oldest run
// (created=<=DATE; repeats are dropped, and a window that does not move the
// oldest run is followed by one with created=<DATE), then pairs over all the
// runs and goes on. An event stops when its oldest run is more than 90 days
// old or a window held every older run; pairs whose failed run is more than
// 90 days old are not examined, and a repository stops after 10 pairs in a
// row whose log was gone (pairs turned down before the log was asked for
// leave that count as it is).
//
// Everything is written under imports/mining (ignored by git), mode 0600:
//   <owner>__<repo>/state.json        repository facts, list progress, examined pairs, request counts
//   <owner>__<repo>/runs-<event>.json the run lists, trimmed to what pairing needs
//   <owner>__<repo>/workflows.json    workflow IDs, names and paths
//   <owner>__<repo>/<failed_run_id>/  a kept pair: raw.log, prepared.json (aftergreen-logprep),
//                                     excerpt.txt (aftergreen-select-v2 at a 12000 budget,
//                                     numbered lines) and meta.json (MinedPair)
//   stats.json, stats.md              the counts
// A rerun reuses the lists, skips examined pairs and pairs with a meta.json,
// and goes on. --stats-only rewrites the stats from what is on disk.
//
// Branch names, commit message lines and patches are redacted with the log
// rules (aftergreen-logprep -texts) before they are written. No author name or
// e-mail address is kept, and a pull request merge's first line loses the
// account it names (commitLine). A repository named by a LogDx-CI case is
// never mined.

import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { contextStats, modelText } from "../src/context.ts";
import {
  commitLine,
  compareRejection,
  ghStatus,
  cutText,
  findCandidates,
  firstFailedJob,
  patchText,
  PATCH_BYTES,
  createdParam,
  laggingEvent,
  logGoneStreak,
  nextWindow,
  OLDER_LIMITS,
  rerunAttempts,
  runRow,
  samePassingJob,
  windowStop,
  type Candidate,
  type CompareFile,
  type CompareRecord,
  type JobRow,
  type MinedPair,
  type RunRow,
  type RunWindow,
} from "../src/mining.ts";
import { selectV2 } from "../src/select.ts";
import type { PreparedLog } from "../src/types.ts";
import { buildLogprep, discoverCases, LOGPREP, readJson, redact, REPO, writeAtomic } from "./cases.ts";
import { table } from "./score.ts";

export const MINING = join(REPO, "imports", "mining");

type Family = "JavaScript/TypeScript" | "Python" | "Go" | "Rust" | "Java/Kotlin" | "Ruby";

// The pilot's repositories. Those of eval are kept out of the memory.
export const PILOT: { repo: string; family: Family; split: "memory" | "eval" }[] = [
  ...["vitejs/vite", "vuejs/core", "sveltejs/svelte", "nestjs/nest", "withastro/astro", "eslint/eslint"].map((repo) => ({ repo, family: "JavaScript/TypeScript" as Family })),
  ...["django/django", "pydantic/pydantic", "psf/black", "python-poetry/poetry", "matplotlib/matplotlib"].map((repo) => ({ repo, family: "Python" as Family })),
  ...["prometheus/prometheus", "gohugoio/hugo", "containerd/containerd"].map((repo) => ({ repo, family: "Go" as Family })),
  ...["astral-sh/ruff", "tauri-apps/tauri", "bevyengine/bevy"].map((repo) => ({ repo, family: "Rust" as Family })),
  ...["quarkusio/quarkus", "keycloak/keycloak"].map((repo) => ({ repo, family: "Java/Kotlin" as Family })),
  { repo: "rails/rails", family: "Ruby" as Family },
].map((r) => ({ ...r, split: ["eslint/eslint", "psf/black", "gohugoio/hugo", "astral-sh/ruff", "keycloak/keycloak"].includes(r.repo) ? "eval" : "memory" }));

const EVENTS = ["push", "pull_request"] as const;
const RUNS_PER_EVENT = 1000;
const PER_PAGE = 100;
const MIN_REMAINING = 500;
const EXCERPT_BUDGET = 12000;
const PATCH_PRECUT = 64 * 1024; // the patch text redacted, before the cut to PATCH_BYTES

// What happened to an examined pair.
export type Examined = {
  failed_run_id: number;
  passing_run_id: number;
  kind: "fix" | "rerun";
  event: string;
  outcome: "kept" | "compare_rejected" | "no_failed_job" | "job_not_rerun" | "log_gone" | "log_unpreparable" | "error";
  reason: string | null;
  compare_status: string | null; // the fix compare's status, not_found, not_found_fork or error:<HTTP status>
  compare: { ahead_by: number; behind_by: number; commits: number; files: number } | null;
  requests: number;
};

type Purpose = "repo" | "workflows" | "lists" | "pairs" | "hidden";

type RepoState = {
  repo: string;
  info: { id: number; full_name: string; private: boolean; archived: boolean; default_branch: string } | null;
  skip: string | null;
  lists: Record<string, { pages: number; total_count: number; done: boolean }>;
  workflows_done: boolean;
  requests: Record<Purpose, number>;
  examined: Examined[];
  attempt1: Record<string, string | null>; // run ID: attempt 1's conclusion, for runs that succeeded on a later attempt
  older?: OlderState; // --created-before
};

// The windows of older runs listed per event, and why each event or the
// repository stopped.
type OlderState = { events: Record<string, { windows: RunWindow[]; done: string | null }>; log_gone_streak: number; stopped: string | null };

// manual_requests: requests sent by hand while the miner was set up.
type GlobalState = { rate_limit_checks: number; manual_requests?: number; sessions: { started_at: string; ended_at: string | null; requests: number; stopped: string | null; core_at_start: unknown; core_at_end: unknown }[] };

class Stop extends Error {}

const GH_ENV = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GH_PAGER: "cat", PAGER: "cat" };

// gh api --method GET path, its stdout streamed to outFile. status is 200,
// the HTTP status of an error, or 0 when gh gave none. A job log holds
// terminal escape sequences, which gh writes only when allowed (raw); the
// file is never shown on a terminal, and aftergreen-logprep removes them.
function ghGet(path: string, outFile: string, raw = false, timeoutMs = 10 * 60_000): Promise<{ status: number; message: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: { status: number; message: string }) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const fd = openSync(outFile, "w", 0o600);
    const args = ["api", "--method", "GET", "-H", "X-GitHub-Api-Version: 2022-11-28", ...(raw ? ["--allow-escape-sequences"] : []), path];
    const child = spawn("gh", args, { stdio: ["ignore", fd, "pipe"], env: GH_ENV });
    closeSync(fd);
    let err = "";
    child.stderr!.on("data", (d: Buffer) => {
      if (err.length < 4096) err += d.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      finish({ status: 0, message: e.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return finish({ status: 200, message: "" });
      finish({ status: ghStatus(err), message: signal ? `gh was stopped (${signal})` : err.trim().split("\n")[0].slice(0, 200) });
    });
  });
}

class Miner {
  readonly states = new Map<string, RepoState>();
  readonly global: GlobalState;
  private session: GlobalState["sessions"][number];
  private remaining = 0; // core requests left at the last check
  private sinceCheck = 0;
  private tmpCounter = 0;
  readonly maxRequests: number;

  constructor(maxRequests: number, repos: string[]) {
    this.maxRequests = maxRequests;
    mkdirSync(join(MINING, ".tmp"), { recursive: true, mode: 0o700 });
    const g = join(MINING, "global.json");
    this.global = existsSync(g) ? readJson(g) : { rate_limit_checks: 0, sessions: [] };
    this.session = { started_at: new Date().toISOString(), ended_at: null, requests: 0, stopped: null, core_at_start: null, core_at_end: null };
    this.global.sessions.push(this.session);
    for (const repo of repos) this.states.set(repo, loadState(repo));
  }

  // Every request sent: each repository's, the rate limit checks and those
  // sent by hand.
  sent(): number {
    let n = this.global.rate_limit_checks + (this.global.manual_requests ?? 0);
    for (const s of this.states.values()) n += Object.values(s.requests).reduce((a, b) => a + b, 0);
    return n;
  }

  saveGlobal(): void {
    writeAtomic(join(MINING, "global.json"), JSON.stringify(this.global, null, 2) + "\n");
  }

  async checkRateLimit(): Promise<void> {
    if (this.sent() >= this.maxRequests) throw new Stop(`${this.maxRequests} requests sent`);
    const tmp = this.tmp("rate");
    this.global.rate_limit_checks++;
    this.session.requests++;
    const r = await ghGet("rate_limit", tmp);
    const body = r.status === 200 ? readJson(tmp) : null;
    rmSync(tmp, { force: true });
    this.saveGlobal();
    if (!body) throw new Stop(`the rate limit could not be read: ${r.status} ${r.message}`);
    const core = body.resources.core;
    this.session.core_at_end = { limit: core.limit, remaining: core.remaining, used: core.used, reset: new Date(core.reset * 1000).toISOString() };
    if (this.session.core_at_start === null) this.session.core_at_start = this.session.core_at_end;
    this.remaining = core.remaining;
    this.sinceCheck = 0;
    console.log(`rate limit: ${core.remaining} of ${core.limit} core requests left; ${this.sent()} requests sent in all`);
    if (core.remaining < MIN_REMAINING) throw new Stop(`fewer than ${MIN_REMAINING} core requests left (${core.remaining})`);
  }

  tmp(tag: string): string {
    return join(MINING, ".tmp", `${process.pid}-${++this.tmpCounter}-${tag}`);
  }

  // One GET, counted for the repository, after the limits are checked. A
  // server error is tried once more after 10 s; a rate limit stops mining.
  async get(state: RepoState, purpose: Purpose, path: string, outFile: string, raw = false): Promise<{ status: number; message: string }> {
    for (let attempt = 0; ; attempt++) {
      if (this.sent() >= this.maxRequests) throw new Stop(`${this.maxRequests} requests sent`);
      if (this.sinceCheck >= 100 || this.remaining - this.sinceCheck < MIN_REMAINING + 10) await this.checkRateLimit();
      state.requests[purpose]++;
      this.session.requests++;
      this.sinceCheck++;
      const r = await ghGet(path, outFile, raw);
      saveState(state);
      if ((r.status === 403 || r.status === 429) && /rate limit/i.test(r.message)) {
        rmSync(outFile, { force: true });
        throw new Stop(`GitHub answered with a rate limit: ${r.message}`);
      }
      if (r.status >= 500 && attempt === 0) {
        console.log(`  HTTP ${r.status}; trying once more in 10 s`);
        await new Promise((res) => setTimeout(res, 10_000));
        continue;
      }
      return r;
    }
  }

  async getJson(state: RepoState, purpose: Purpose, path: string): Promise<{ status: number; message: string; body: any }> {
    const tmp = this.tmp("json");
    const r = await this.get(state, purpose, path, tmp);
    let body: any = null;
    if (r.status === 200) {
      try {
        body = readJson(tmp);
      } catch {
        rmSync(tmp, { force: true });
        return { status: 0, message: "the reply is not JSON", body: null };
      }
    }
    rmSync(tmp, { force: true });
    return { ...r, body };
  }

  endSession(stopped: string | null): void {
    this.session.ended_at = new Date().toISOString();
    this.session.stopped = stopped;
    this.saveGlobal();
  }
}

function repoDir(repo: string): string {
  return join(MINING, repo.replace("/", "__"));
}

function loadState(repo: string): RepoState {
  const path = join(repoDir(repo), "state.json");
  if (existsSync(path)) return readJson(path);
  return { repo, info: null, skip: null, lists: {}, workflows_done: false, requests: { repo: 0, workflows: 0, lists: 0, pairs: 0, hidden: 0 }, examined: [], attempt1: {} };
}

function saveState(s: RepoState): void {
  mkdirSync(repoDir(s.repo), { recursive: true, mode: 0o700 });
  writeAtomic(join(repoDir(s.repo), "state.json"), JSON.stringify(s, null, 1) + "\n");
}

function readRuns(repo: string, event: string): RunRow[] {
  const path = join(repoDir(repo), `runs-${event}.json`);
  return existsSync(path) ? readJson(path) : [];
}

function readWorkflows(repo: string): Map<number, { name: string; path: string }> {
  const path = join(repoDir(repo), "workflows.json");
  const list: { id: number; name: string; path: string }[] = existsSync(path) ? readJson(path) : [];
  return new Map(list.map((w) => [w.id, { name: w.name, path: w.path }]));
}

// The repositories LogDx-CI's cases come from, lower case.
function logdxRepos(logdx: string): Set<string> {
  const out = new Set<string>();
  for (const c of discoverCases(logdx)) {
    const repo = readJson(join(c.dir, "case.json")).repo;
    if (typeof repo !== "string" || repo === "") throw new Error(`${c.id}: case.json has no repo`);
    out.add(repo.toLowerCase());
  }
  return out;
}

// Repository facts, workflows and run lists, from the cache or GitHub.
async function survey(m: Miner, state: RepoState, excluded: Set<string>): Promise<void> {
  const repo = state.repo;
  if (excluded.has(repo.toLowerCase())) state.skip = "named by a LogDx-CI case";
  if (state.skip) return;
  if (state.info === null) {
    const r = await m.getJson(state, "repo", `repos/${repo}`);
    if (r.status !== 200) {
      state.skip = r.status === 404 ? "not found" : `could not be read (HTTP ${r.status})`;
      return saveState(state);
    }
    const b = r.body;
    state.info = { id: b.id, full_name: b.full_name, private: b.private, archived: b.archived, default_branch: b.default_branch };
    saveState(state);
  }
  const info = state.info;
  if (excluded.has(info.full_name.toLowerCase())) state.skip = "named by a LogDx-CI case";
  else if (info.private) state.skip = "private";
  else if (info.archived) state.skip = "archived";
  if (state.skip) return saveState(state);

  if (!state.workflows_done) {
    const all: { id: number; name: string; path: string }[] = [];
    for (let page = 1; ; page++) {
      const r = await m.getJson(state, "workflows", `repos/${repo}/actions/workflows?per_page=${PER_PAGE}&page=${page}`);
      if (r.status !== 200) throw new Error(`${repo}: workflows: HTTP ${r.status} ${r.message}`);
      for (const w of r.body.workflows) all.push({ id: w.id, name: w.name, path: w.path });
      if (r.body.workflows.length < PER_PAGE || page * PER_PAGE >= r.body.total_count) break;
    }
    writeAtomic(join(repoDir(repo), "workflows.json"), JSON.stringify(all, null, 1) + "\n");
    state.workflows_done = true;
    saveState(state);
  }

  for (const event of EVENTS) {
    const progress = (state.lists[event] ??= { pages: 0, total_count: 0, done: false });
    const runs = readRuns(repo, event);
    const seen = new Set(runs.map((r) => r.id));
    while (!progress.done) {
      const page = progress.pages + 1;
      const r = await m.getJson(state, "lists", `repos/${repo}/actions/runs?event=${event}&status=completed&exclude_pull_requests=true&per_page=${PER_PAGE}&page=${page}`);
      if (r.status !== 200) throw new Error(`${repo}: ${event} runs page ${page}: HTTP ${r.status} ${r.message}`);
      for (const run of r.body.workflow_runs) {
        if (!seen.has(run.id)) {
          seen.add(run.id);
          runs.push(runRow(run, info.id));
        }
      }
      progress.pages = page;
      progress.total_count = r.body.total_count;
      progress.done = r.body.workflow_runs.length < PER_PAGE || page * PER_PAGE >= Math.min(r.body.total_count, RUNS_PER_EVENT);
      writeAtomic(join(repoDir(repo), `runs-${event}.json`), JSON.stringify(runs) + "\n");
      saveState(state);
      console.log(`[${repo}] ${event} runs: page ${page}, ${runs.length} runs`);
    }
  }
  if (EVENTS.every((e) => readRuns(repo, e).length === 0)) {
    state.skip = "no push or pull_request runs";
    saveState(state);
  }
}

function allRuns(repo: string): RunRow[] {
  return EVENTS.flatMap((e) => readRuns(repo, e));
}

function olderState(s: RepoState): OlderState {
  return (s.older ??= { events: {}, log_gone_streak: 0, stopped: null });
}

function oldestRun(runs: RunRow[]): string | null {
  let at: string | null = null;
  for (const r of runs) if (at === null || Date.parse(r.created_at) < Date.parse(at)) at = r.created_at;
  return at;
}

// Lists one window of runs older than those cached, for the event whose
// oldest cached run is the most recent; false when every event is done.
async function listOlderWindow(m: Miner, state: RepoState, cutoffMs: number): Promise<boolean> {
  const repo = state.repo;
  const older = olderState(state);
  const oldest: Record<string, string | null> = {};
  const done: Record<string, boolean> = {};
  for (const event of EVENTS) {
    const ev = (older.events[event] ??= { windows: [], done: null });
    const runs = readRuns(repo, event);
    oldest[event] = oldestRun(runs);
    const first = state.lists[event];
    if (ev.done === null && ev.windows.length === 0 && first?.done && first.total_count <= runs.length) ev.done = "no older runs";
    if (ev.done === null && oldest[event] !== null && Date.parse(oldest[event]!) < cutoffMs) ev.done = `reached runs older than ${OLDER_LIMITS.maxAgeDays} days`;
    done[event] = ev.done !== null;
  }
  saveState(state);
  const event = laggingEvent(oldest, done);
  if (event === null) return false;
  const ev = older.events[event];
  const runs = readRuns(repo, event);
  const seen = new Set(runs.map((r) => r.id));
  let w = ev.windows.at(-1);
  if (w === undefined || w.done) {
    w = { ...nextWindow(oldest[event]!, w ?? null), pages: 0, total_count: 0, done: false };
    ev.windows.push(w);
    saveState(state);
  }
  while (!w.done) {
    const page = w.pages + 1;
    const r = await m.getJson(state, "lists", `repos/${repo}/actions/runs?event=${event}&status=completed&exclude_pull_requests=true&${createdParam(w)}&per_page=${PER_PAGE}&page=${page}`);
    if (r.status !== 200) throw new Error(`${repo}: ${event} runs ${w.op}${w.before} page ${page}: HTTP ${r.status} ${r.message}`);
    for (const run of r.body.workflow_runs) {
      if (!seen.has(run.id)) {
        seen.add(run.id);
        runs.push(runRow(run, state.info!.id));
      }
    }
    w.pages = page;
    w.total_count = r.body.total_count;
    w.done = r.body.workflow_runs.length < PER_PAGE || page * PER_PAGE >= Math.min(r.body.total_count, RUNS_PER_EVENT);
    writeAtomic(join(repoDir(repo), `runs-${event}.json`), JSON.stringify(runs) + "\n");
    saveState(state);
    console.log(`[${repo}] ${event} runs created ${w.op}${w.before}: page ${page}, ${runs.length} runs`);
  }
  ev.done = windowStop(w, oldestRun(runs)!, cutoffMs, RUNS_PER_EVENT);
  saveState(state);
  return true;
}

// A job list, page by page, until pick finds a job or the pages end.
async function findJob(m: Miner, state: RepoState, path: string, pick: (jobs: JobRow[]) => JobRow | null, count: () => void): Promise<{ job: JobRow | null; error: string | null }> {
  for (let page = 1; ; page++) {
    count();
    const r = await m.getJson(state, "pairs", `${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`);
    if (r.status !== 200) return { job: null, error: `jobs: HTTP ${r.status}` };
    const jobs: JobRow[] = r.body.jobs.map((j: any) => ({ id: j.id, name: j.name, conclusion: j.conclusion ?? null }));
    const job = pick(jobs);
    if (job || jobs.length < PER_PAGE || page * PER_PAGE >= r.body.total_count) return { job, error: null };
  }
}

type CompareOutcome = { label: string; body: any | null };

async function compare(m: Miner, state: RepoState, base: string, head: string, fork: boolean, count: () => void): Promise<CompareOutcome> {
  count();
  const r = await m.getJson(state, "pairs", `repos/${state.repo}/compare/${base}...${head}`);
  if (r.status === 404) return { label: fork ? "not_found_fork" : "not_found", body: null };
  if (r.status !== 200) return { label: `error:${r.status}`, body: null };
  return { label: r.body.status, body: r.body };
}

function compareFacts(body: any) {
  return { status: body.status, ahead_by: body.ahead_by, behind_by: body.behind_by, total_commits: body.total_commits, files: (body.files ?? []).length };
}

// The texts a compare contributes to redaction: its commits' first message
// lines, then its patch cut to PATCH_PRECUT.
function compareTexts(body: any): { messages: string[]; patch: { text: string; cut: boolean; bytes: number } } {
  const files: CompareFile[] = body.files ?? [];
  const full = patchText(files);
  const pre = cutText(full, PATCH_PRECUT);
  return {
    messages: (body.commits ?? []).map((c: any) => commitLine(String(c.commit?.message ?? ""))),
    patch: { ...pre, bytes: Buffer.byteLength(full, "utf8") },
  };
}

function compareRecord(body: any, base: string, head: string, messages: string[], patch: string, cut: boolean, bytes: number): CompareRecord {
  const final = cutText(patch, PATCH_BYTES);
  return {
    base,
    head,
    status: body.status,
    ahead_by: body.ahead_by,
    behind_by: body.behind_by,
    commits: (body.commits ?? []).map((c: any, i: number) => ({ sha: c.sha, message: messages[i] })),
    files: (body.files ?? []).map((f: any) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
    patch: final.text,
    patch_bytes: bytes,
    patch_cut: cut || final.cut,
  };
}

async function examine(m: Miner, state: RepoState, c: Candidate, split: "memory" | "eval", workflows: Map<number, { name: string; path: string }>): Promise<Examined> {
  const repo = state.repo;
  const rec: Examined = { failed_run_id: c.failed.id, passing_run_id: c.passing.id, kind: c.kind, event: c.failed.event, outcome: "error", reason: null, compare_status: null, compare: null, requests: 0 };
  const count = () => rec.requests++;
  const fork = c.failed.head_repository_fork;

  // 1. The fix.
  let fix: any = null;
  if (c.kind === "fix") {
    const cmp = await compare(m, state, c.failed.head_sha, c.passing.head_sha, fork, count);
    rec.compare_status = cmp.label;
    if (cmp.body === null) return { ...rec, outcome: "compare_rejected", reason: cmp.label };
    const facts = compareFacts(cmp.body);
    rec.compare = { ahead_by: facts.ahead_by, behind_by: facts.behind_by, commits: facts.total_commits, files: facts.files };
    const why = compareRejection(facts);
    if (why !== null) return { ...rec, outcome: "compare_rejected", reason: why };
    fix = cmp.body;
  }

  // 2. The failed job, and 3. the same job passing.
  const failed = await findJob(m, state, `repos/${repo}/actions/runs/${c.failed.id}/attempts/${c.failed.run_attempt}/jobs`, firstFailedJob, count);
  if (failed.error) return { ...rec, outcome: "error", reason: failed.error };
  if (!failed.job) return { ...rec, outcome: "no_failed_job" };
  const failedJob = failed.job;
  const passing = await findJob(m, state, `repos/${repo}/actions/runs/${c.passing.id}/jobs?filter=latest`, (jobs) => samePassingJob(failedJob.name, jobs), count);
  if (passing.error) return { ...rec, outcome: "error", reason: passing.error };
  if (!passing.job) return { ...rec, outcome: "job_not_rerun" };

  // 4. The log.
  const dir = join(repoDir(repo), String(c.failed.id));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logTmp = join(dir, ".raw.log.part");
  count();
  const log = await m.get(state, "pairs", `repos/${repo}/actions/jobs/${failedJob.id}/logs`, logTmp, true);
  if (log.status !== 200) {
    rmSync(dir, { recursive: true, force: true });
    if (log.status === 404 || log.status === 410) return { ...rec, outcome: "log_gone", reason: `HTTP ${log.status}` };
    return { ...rec, outcome: "error", reason: `log: ${log.status ? `HTTP ${log.status}` : log.message}` };
  }
  renameSync(logTmp, join(dir, "raw.log"));

  // The prior pass, and what changed since.
  let prior: any = null;
  let priorMissing: string | null = null;
  if (c.prior_pass === null) priorMissing = "no_prior_pass";
  else if (c.prior_pass.head_sha === c.failed.head_sha) priorMissing = "same_commit";
  else {
    const cmp = await compare(m, state, c.prior_pass.head_sha, c.failed.head_sha, fork, count);
    if (cmp.body === null) priorMissing = cmp.label;
    else {
      const facts = compareFacts(cmp.body);
      const why = compareRejection(facts);
      if (why === null) prior = cmp.body;
      else priorMissing = why === "commits" ? `commits:${facts.total_commits}` : why === "files" ? `files:${facts.files}` : why;
    }
  }

  // The prepared log and its excerpt.
  try {
    execFileSync(LOGPREP, ["-out", join(dir, "prepared.json"), join(dir, "raw.log")], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    const stderr = (e as { stderr?: Buffer }).stderr?.toString("utf8").trim() ?? "";
    return { ...rec, outcome: "log_unpreparable", reason: stderr.replace(/^aftergreen-logprep: /, "").slice(0, 200) };
  }
  const p: PreparedLog = readJson(join(dir, "prepared.json"));
  const ctx = selectV2(p, EXCERPT_BUDGET);
  writeAtomic(join(dir, "excerpt.txt"), modelText(ctx) + "\n");
  const stats = contextStats(ctx);

  // Redaction of the branch, commit lines and patches, in one call.
  const fixTexts = fix ? compareTexts(fix) : null;
  const priorTexts = prior ? compareTexts(prior) : null;
  const texts = [c.failed.head_branch ?? "", ...(fixTexts?.messages ?? []), fixTexts?.patch.text ?? "", ...(priorTexts?.messages ?? []), priorTexts?.patch.text ?? ""];
  const red = redact(dir, texts).texts;
  let at = 1;
  const take = (n: number) => red.slice(at, (at += n));
  const fixMessages = take(fixTexts?.messages.length ?? 0);
  const [fixPatch] = take(1);
  const priorMessages = take(priorTexts?.messages.length ?? 0);
  const [priorPatch] = take(1);

  const wf = workflows.get(c.failed.workflow_id);
  const meta: MinedPair = {
    split,
    repo,
    workflow: { path: wf?.path ?? c.failed.path, name: wf?.name ?? null },
    event: c.failed.event,
    head_repository_fork: fork,
    branch: c.failed.head_branch === null ? null : red[0],
    kind: c.kind,
    failed_run: { id: c.failed.id, attempt: c.failed.run_attempt, created_at: c.failed.created_at, head_sha: c.failed.head_sha },
    failed_job: { id: failedJob.id, name: failedJob.name },
    passing_run: { id: c.passing.id, created_at: c.passing.created_at, head_sha: c.passing.head_sha },
    failures_between: c.failures_between,
    fix: fix ? compareRecord(fix, c.failed.head_sha, c.passing.head_sha, fixMessages, fixPatch, fixTexts!.patch.cut, fixTexts!.patch.bytes) : null,
    prior_pass: c.prior_pass ? { run_id: c.prior_pass.id, head_sha: c.prior_pass.head_sha, created_at: c.prior_pass.created_at } : null,
    prior_pass_compare: prior ? compareRecord(prior, c.prior_pass!.head_sha, c.failed.head_sha, priorMessages, priorPatch, priorTexts!.patch.cut, priorTexts!.patch.bytes) : null,
    prior_pass_compare_missing: priorMissing,
    log: { bytes: statSync(join(dir, "raw.log")).size, line_count: p.line_count, redactions: p.redactions },
    excerpt: { method: "aftergreen-select-v2", budget: EXCERPT_BUDGET, lines_shown: stats.lines_shown, gaps: stats.gaps },
    mined_at: new Date().toISOString(),
  };
  writeAtomic(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  return { ...rec, outcome: "kept" };
}

function keptPairs(repo: string): MinedPair[] {
  const dir = repoDir(repo);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => /^\d+$/.test(d) && existsSync(join(dir, d, "meta.json")))
    .map((d) => readJson(join(dir, d, "meta.json")) as MinedPair);
}

// Examines pairs until the caps are reached; returns why it stopped early, if
// it did to leave requests for the hidden-rerun checks. With cutoffMs
// (--created-before), a repository whose pairs run out lists older runs, and
// pairs whose failed run is older than the cutoff are passed over.
async function minePairs(m: Miner, repos: typeof PILOT, maxPairs: number, maxPerRepo: number, reserve: number, cutoffMs: number | null): Promise<string | null> {
  const queues = new Map<string, Candidate[]>();
  const kept = new Map<string, number>();
  const candidates = (repo: string): Candidate[] => {
    const s = m.states.get(repo)!;
    const done = new Set(s.examined.map((e) => e.failed_run_id));
    for (const p of keptPairs(repo)) done.add(p.failed_run.id);
    return findCandidates(allRuns(repo)).filter((c) => !done.has(c.failed.id) && (cutoffMs === null || Date.parse(c.failed.created_at) >= cutoffMs));
  };
  for (const r of repos) {
    const s = m.states.get(r.repo)!;
    if (s.skip) continue;
    kept.set(r.repo, keptPairs(r.repo).length);
    queues.set(r.repo, candidates(r.repo));
  }
  const total = () => [...kept.values()].reduce((a, b) => a + b, 0);
  for (let progress = true; progress && total() < maxPairs; ) {
    progress = false;
    for (const r of repos) {
      const q = queues.get(r.repo);
      if (!q || total() >= maxPairs) continue;
      const s = m.states.get(r.repo)!;
      const workflows = readWorkflows(r.repo);
      while ((kept.get(r.repo) ?? 0) < maxPerRepo) {
        if (q.length === 0) {
          if (cutoffMs === null || s.older?.stopped || !(await listOlderWindow(m, s, cutoffMs))) break;
          q.push(...candidates(r.repo));
          continue;
        }
        // A pair takes a handful of requests; 20 more stay free for it.
        if (m.sent() + reserve + 20 >= m.maxRequests) return `pairs stopped with ${m.maxRequests - m.sent()} requests left, kept for the hidden-rerun checks`;
        const c = q.shift()!;
        const rec = await examine(m, s, c, r.split, workflows);
        s.examined.push(rec);
        if (cutoffMs !== null) {
          const o = olderState(s);
          o.log_gone_streak = logGoneStreak(o.log_gone_streak, rec.outcome);
          if (o.log_gone_streak >= OLDER_LIMITS.logGoneInRow) o.stopped = `${OLDER_LIMITS.logGoneInRow} pairs in a row had gone logs`;
        }
        saveState(s);
        console.log(`[${r.repo}] run ${c.failed.id} (${c.kind}, ${c.failed.event}): ${rec.outcome}${rec.reason ? ` (${rec.reason})` : ""} | ${rec.requests} requests | ${m.sent()} sent`);
        if (s.older?.stopped && cutoffMs !== null) {
          console.log(`[${r.repo}] stopped: ${s.older.stopped}`);
          q.length = 0;
          break;
        }
        if (rec.outcome === "kept") {
          kept.set(r.repo, (kept.get(r.repo) ?? 0) + 1);
          progress = true;
          break;
        }
      }
    }
  }
  return null;
}

// Checks attempt 1 of runs that succeeded on a later attempt, taking the
// repositories in turn, most recent run first, up to maxChecks.
async function checkHiddenReruns(m: Miner, repos: typeof PILOT, maxChecks: number): Promise<void> {
  const queues = repos
    .filter((r) => !m.states.get(r.repo)!.skip)
    .map((r) => {
      const s = m.states.get(r.repo)!;
      return { repo: r.repo, s, q: rerunAttempts(allRuns(r.repo)).filter((run) => !(String(run.id) in s.attempt1)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)) };
    });
  let checked = 0;
  while (checked < maxChecks && queues.some((x) => x.q.length > 0)) {
    for (const { repo, s, q } of queues) {
      const run = q.shift();
      if (!run || checked >= maxChecks) continue;
      const res = await m.getJson(s, "hidden", `repos/${repo}/actions/runs/${run.id}/attempts/1`);
      checked++;
      s.attempt1[String(run.id)] = res.status === 200 ? (res.body.conclusion ?? null) : `error:${res.status}`;
      saveState(s);
    }
  }
  console.log(`attempt 1 checked for ${checked} runs in this session`);
}

// ---- stats ----

type Counts = Record<string, number>;
const bump = (c: Counts, k: string, n = 1) => {
  c[k] = (c[k] ?? 0) + n;
};

export function writeStats(repos: typeof PILOT, global: GlobalState): void {
  const pairs: (MinedPair & { family: string })[] = [];
  const perRepo = repos.map((r) => {
    const s = loadState(r.repo);
    const runs = allRuns(r.repo);
    const conclusions: Counts = {};
    for (const run of runs) bump(conclusions, run.conclusion ?? "none");
    const candidates = s.skip ? [] : findCandidates(runs);
    const outcomes: Counts = {};
    const compareStatuses: Counts = {};
    for (const e of s.examined) {
      bump(outcomes, e.outcome === "compare_rejected" ? `compare_rejected:${e.reason}` : e.outcome);
      if (e.compare_status) bump(compareStatuses, e.compare_status);
    }
    const kept = keptPairs(r.repo);
    pairs.push(...kept.map((p) => ({ ...p, family: r.family })));
    const reruns = rerunAttempts(runs);
    const attempt1: Counts = {};
    for (const run of reruns) if (String(run.id) in s.attempt1) bump(attempt1, s.attempt1[String(run.id)] ?? "none");
    return {
      repo: r.repo,
      family: r.family,
      split: r.split,
      skipped: s.skip,
      runs_scanned: runs.length,
      runs_by_event: Object.fromEntries(EVENTS.map((e) => [e, runs.filter((x) => x.event === e).length])),
      list_total_count: Object.fromEntries(EVENTS.map((e) => [e, s.lists[e]?.total_count ?? null])),
      conclusions,
      failed_runs: conclusions.failure ?? 0,
      pairs_found: candidates.length,
      pairs_found_by_kind: { fix: candidates.filter((c) => c.kind === "fix").length, rerun: candidates.filter((c) => c.kind === "rerun").length },
      pairs_examined: s.examined.length,
      pairs_kept: kept.length,
      outcomes,
      job_not_rerun: outcomes.job_not_rerun ?? 0,
      logs_gone: outcomes.log_gone ?? 0,
      compare_statuses: compareStatuses,
      hidden_reruns: { runs_succeeded_after_attempt_1: reruns.length, attempt_1_checked: Object.values(attempt1).reduce((a, b) => a + b, 0), attempt_1_conclusions: attempt1, hidden_reruns: attempt1.failure ?? 0 },
      requests: { ...s.requests, total: Object.values(s.requests).reduce((a, b) => a + b, 0) },
      older: s.older
        ? {
            windows: Object.fromEntries(EVENTS.map((e) => [e, s.older!.events[e]?.windows.length ?? 0])),
            oldest_run: Object.fromEntries(EVENTS.map((e) => [e, oldestRun(readRuns(r.repo, e))])),
            events_done: Object.fromEntries(EVENTS.map((e) => [e, s.older!.events[e]?.done ?? null])),
            log_gone_streak: s.older.log_gone_streak,
            stopped: s.older.stopped,
          }
        : null,
    };
  });
  const by = (f: (p: (typeof pairs)[number]) => string) => {
    const c: Counts = {};
    for (const p of pairs) bump(c, f(p));
    return c;
  };
  const fixes = pairs.filter((p) => p.fix !== null);
  const failedAt = pairs.map((p) => p.failed_run.created_at).sort();
  const sum = (f: (r: (typeof perRepo)[number]) => number) => perRepo.reduce((a, r) => a + f(r), 0);
  const repoRequests = sum((r) => r.requests.total);
  const stats = {
    written_at: new Date().toISOString(),
    limits: { max_requests: 4000, min_core_remaining: MIN_REMAINING, runs_per_event: RUNS_PER_EVENT, compare: { commits: "1 to 5", max_files: 20 }, patch_bytes: PATCH_BYTES, excerpt_budget: EXCERPT_BUDGET },
    totals: {
      repos: repos.length,
      repos_skipped: perRepo.filter((r) => r.skipped).map((r) => ({ repo: r.repo, reason: r.skipped })),
      runs_scanned: sum((r) => r.runs_scanned),
      failed_runs: sum((r) => r.failed_runs),
      pairs_found: sum((r) => r.pairs_found),
      pairs_examined: sum((r) => r.pairs_examined),
      pairs_kept: pairs.length,
      job_not_rerun: sum((r) => r.job_not_rerun),
      logs_gone: sum((r) => r.logs_gone),
      hidden_reruns: sum((r) => r.hidden_reruns.hidden_reruns),
      hidden_rerun_candidates: sum((r) => r.hidden_reruns.runs_succeeded_after_attempt_1),
      hidden_rerun_checked: sum((r) => r.hidden_reruns.attempt_1_checked),
      requests: { by_repositories: repoRequests, rate_limit_checks: global.rate_limit_checks, by_hand: global.manual_requests ?? 0, total: repoRequests + global.rate_limit_checks + (global.manual_requests ?? 0) },
      kept_by_kind: by((p) => p.kind),
      kept_by_split: by((p) => p.split),
      kept_by_event: by((p) => p.event),
      kept_by_family: by((p) => p.family),
      kept_from_forks: pairs.filter((p) => p.head_repository_fork).length,
      fix_commits: by((p) => (p.fix ? String(p.fix.commits.length) : "rerun")),
      fix_files: by((p) => (p.fix ? String(p.fix.files.length) : "rerun")),
      fix_patch_cut: fixes.filter((p) => p.fix!.patch_cut).length,
      prior_pass_compare_usable: pairs.filter((p) => p.prior_pass_compare !== null).length,
      prior_pass_compare_missing: by((p) => p.prior_pass_compare_missing ?? "usable"),
      failed_created_at: failedAt.length ? { first: failedAt[0], last: failedAt[failedAt.length - 1] } : null,
    },
    sessions: global.sessions,
    repos: perRepo,
  };
  writeAtomic(join(MINING, "stats.json"), JSON.stringify(stats, null, 2) + "\n");

  const t = stats.totals;
  const kv = (c: Counts) => Object.entries(c).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  const md = [
    "# Mining pilot: failed-then-fixed runs",
    "",
    `Written ${stats.written_at}. ${t.repos} repositories; ${t.repos_skipped.length} skipped. Requests sent: ${t.requests.total} (${t.requests.by_repositories} for repositories, ${t.requests.rate_limit_checks} rate limit checks, ${t.requests.by_hand} by hand while the miner was set up), in ${global.sessions.length} session(s).`,
    "",
    "Pairs are a failed run and the next successful run of its group (event, workflow, branch; for pull_request also the head repository), among runs that concluded success or failure. They are examined most recent failure first, and each examined pair is counted under the first check it fails: the fix compare (kind fix only), a failed job in the failed attempt, the same job passing (job_not_rerun), the log still there (log_gone). A pair that was found but not examined was left when the caps were reached.",
    "",
    "## Totals",
    "",
    table(
      ["runs scanned", "failed runs", "pairs found", "pairs examined", "pairs kept", "job_not_rerun", "logs gone", "hidden reruns (attempt 1 failed) / checked / runs that succeeded after attempt 1"],
      [[t.runs_scanned, t.failed_runs, t.pairs_found, t.pairs_examined, t.pairs_kept, t.job_not_rerun, t.logs_gone, `${t.hidden_reruns} / ${t.hidden_rerun_checked} / ${t.hidden_rerun_candidates}`].map(String)],
    ),
    "",
    table(
      ["kept by", "counts"],
      [
        ["kind", kv(t.kept_by_kind)],
        ["split", kv(t.kept_by_split)],
        ["event", kv(t.kept_by_event)],
        ["language family", kv(t.kept_by_family)],
        ["head repository is a fork", String(t.kept_from_forks)],
        ["commits per fix", kv(t.fix_commits)],
        ["files per fix", kv(t.fix_files)],
        ["fix patches cut to 8 KB", `${t.fix_patch_cut} of ${fixes.length}`],
        ["prior-pass compare", `${t.prior_pass_compare_usable} of ${t.pairs_kept} usable; ${kv(t.prior_pass_compare_missing)}`],
        ["failed runs' created_at", t.failed_created_at ? `${t.failed_created_at.first} to ${t.failed_created_at.last}` : "none"],
      ],
    ),
    "",
    "## Per repository",
    "",
    table(
      ["repo", "split", "family", "skipped", "runs scanned", "failed runs", "pairs found (fix/rerun)", "examined", "kept", "job_not_rerun", "logs gone", "outcomes", "fix compare statuses", "hidden reruns / checked / candidates", "requests"],
      perRepo.map((r) => [
        r.repo,
        r.split,
        r.family,
        r.skipped ?? "",
        String(r.runs_scanned),
        String(r.failed_runs),
        `${r.pairs_found} (${r.pairs_found_by_kind.fix}/${r.pairs_found_by_kind.rerun})`,
        String(r.pairs_examined),
        String(r.pairs_kept),
        String(r.job_not_rerun),
        String(r.logs_gone),
        kv(r.outcomes),
        kv(r.compare_statuses),
        `${r.hidden_reruns.hidden_reruns} / ${r.hidden_reruns.attempt_1_checked} / ${r.hidden_reruns.runs_succeeded_after_attempt_1}`,
        String(r.requests.total),
      ]),
    ),
    "",
    ...(perRepo.some((r) => r.older)
      ? [
          "## Older runs (--created-before)",
          "",
          `Windows of up to ${RUNS_PER_EVENT} runs created at or before the oldest cached run; pairs whose failed run is more than ${OLDER_LIMITS.maxAgeDays} days old are not examined.`,
          "",
          table(
            ["repo", "windows (push/pull_request)", "oldest push run", "oldest pull_request run", "push stopped", "pull_request stopped", "gone logs in a row", "repository stopped"],
            perRepo
              .filter((r) => r.older)
              .map((r) => {
                const o = r.older!;
                return [r.repo, `${o.windows.push}/${o.windows.pull_request}`, o.oldest_run.push ?? "", o.oldest_run.pull_request ?? "", o.events_done.push ?? "", o.events_done.pull_request ?? "", String(o.log_gone_streak), o.stopped ?? ""];
              }),
          ),
          "",
        ]
      : []),
    "## Sessions",
    "",
    table(
      ["started", "ended", "requests", "stopped because"],
      global.sessions.map((s) => [s.started_at, s.ended_at ?? "", String(s.requests), s.stopped ?? "finished"]),
    ),
    "",
  ].join("\n");
  writeAtomic(join(MINING, "stats.md"), md);
  console.log(`wrote ${join(MINING, "stats.md")}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      repo: { type: "string", multiple: true },
      "max-pairs": { type: "string", default: "300" },
      "max-per-repo": { type: "string", default: "25" },
      "max-requests": { type: "string", default: "4000" },
      "max-hidden-checks": { type: "string", default: "1000000" },
      "survey-only": { type: "boolean", default: false },
      "stats-only": { type: "boolean", default: false },
      "created-before": { type: "boolean", default: false },
      logdx: { type: "string", default: join(homedir(), "aftergreen-data", "LogDx") },
    },
  });
  const int = (name: string, v: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
    return n;
  };
  const maxPairs = int("max-pairs", values["max-pairs"]);
  const maxPerRepo = int("max-per-repo", values["max-per-repo"]);
  const maxRequests = int("max-requests", values["max-requests"]);
  const maxHidden = int("max-hidden-checks", values["max-hidden-checks"]);
  for (const r of values.repo ?? []) if (!PILOT.some((p) => p.repo === r)) throw new Error(`${r} is not in the pilot`);
  const repos = values.repo ? PILOT.filter((p) => values.repo!.includes(p.repo)) : PILOT;
  mkdirSync(MINING, { recursive: true, mode: 0o700 });

  if (values["stats-only"]) {
    const g = join(MINING, "global.json");
    writeStats(PILOT, existsSync(g) ? readJson(g) : { rate_limit_checks: 0, sessions: [] });
    return;
  }

  buildLogprep();
  const excluded = logdxRepos(values.logdx);
  console.log(`${excluded.size} repositories named by LogDx-CI cases are never mined`);
  const m = new Miner(maxRequests, PILOT.map((p) => p.repo));
  let stopped: string | null = null;
  try {
    await m.checkRateLimit();
    for (const r of repos) await survey(m, m.states.get(r.repo)!, excluded);
    if (values["survey-only"]) throw new Stop("survey only");
    const unchecked = repos.reduce((n, r) => {
      const s = m.states.get(r.repo)!;
      return s.skip ? n : n + rerunAttempts(allRuns(r.repo)).filter((run) => !(String(run.id) in s.attempt1)).length;
    }, 0);
    const reserve = Math.min(unchecked, maxHidden);
    console.log(`${unchecked} runs succeeded after attempt 1 and are not checked yet; ${reserve} requests are kept for them`);
    const cutoffMs = values["created-before"] ? Date.now() - OLDER_LIMITS.maxAgeDays * 86_400_000 : null;
    if (cutoffMs !== null) console.log(`older runs: back to ${new Date(cutoffMs).toISOString()}`);
    const early = await minePairs(m, repos, maxPairs, maxPerRepo, reserve, cutoffMs);
    if (early) console.log(early);
    await checkHiddenReruns(m, repos, maxHidden);
    await m.checkRateLimit();
  } catch (e) {
    if (!(e instanceof Stop)) {
      m.endSession(`error: ${e instanceof Error ? e.message : String(e)}`);
      writeStats(PILOT, m.global);
      throw e;
    }
    stopped = e.message;
    console.log(`stopped: ${stopped}`);
  }
  m.endSession(stopped);
  writeStats(PILOT, m.global);
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
