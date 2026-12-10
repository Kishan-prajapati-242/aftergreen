// Failed-then-fixed pairs of GitHub Actions runs: which runs pair up, which
// jobs and compares qualify, and the records the miner (cli/mine.ts) writes.
// Nothing here touches the network or the disk.

// A workflow run as the miner keeps it from GitHub's run list.
export type RunRow = {
  id: number;
  workflow_id: number;
  path: string | null; // the workflow file, such as .github/workflows/ci.yml
  event: string;
  conclusion: string | null;
  head_branch: string | null;
  head_sha: string;
  run_number: number;
  run_attempt: number;
  created_at: string;
  head_repository_id: number | null; // null when the head repository was deleted
  head_repository_fork: boolean; // the head repository is not the repository itself
};

// A run from GitHub's list workflow runs API, trimmed to RunRow. repoId is
// the ID of the repository the runs belong to.
export function runRow(r: any, repoId: number): RunRow {
  const head = r.head_repository ?? null;
  return {
    id: r.id,
    workflow_id: r.workflow_id,
    path: typeof r.path === "string" ? r.path : null,
    event: r.event,
    conclusion: r.conclusion ?? null,
    head_branch: r.head_branch ?? null,
    head_sha: r.head_sha,
    run_number: r.run_number,
    run_attempt: Number.isInteger(r.run_attempt) ? r.run_attempt : 1,
    created_at: r.created_at,
    head_repository_id: head?.id ?? null,
    head_repository_fork: head === null || head.id !== repoId,
  };
}

// The runs that can pair: those that concluded success or failure.
export const PAIRED_CONCLUSIONS = ["success", "failure"];

// A run's group: its event and workflow, and its branch; for pull_request,
// also the head repository. null for a pull_request run whose head
// repository is gone, which cannot be told apart from another's.
export function groupKey(r: RunRow): string | null {
  if (r.event === "pull_request") {
    if (r.head_repository_id === null) return null;
    return JSON.stringify([r.event, r.workflow_id, r.head_repository_id, r.head_branch]);
  }
  return JSON.stringify([r.event, r.workflow_id, r.head_branch]);
}

// Group order: created_at, then run_number.
export function byCreation(a: RunRow, b: RunRow): number {
  return Date.parse(a.created_at) - Date.parse(b.created_at) || a.run_number - b.run_number;
}

// The runs that can pair, by group, each group in order. A run listed twice
// counts once.
export function groupRuns(runs: RunRow[]): Map<string, RunRow[]> {
  const groups = new Map<string, RunRow[]>();
  const seen = new Set<number>();
  for (const r of runs) {
    if (seen.has(r.id) || r.conclusion === null || !PAIRED_CONCLUSIONS.includes(r.conclusion)) continue;
    const key = groupKey(r);
    if (key === null) continue;
    seen.add(r.id);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const g of groups.values()) g.sort(byCreation);
  return groups;
}

export type Kind = "fix" | "rerun";

// A failed run and the next successful run in its group. kind is "rerun"
// when both ran on the same commit. prior_pass is the group's last
// successful run before the failed one; failures_between counts the failed
// runs between the pair.
export type Candidate = {
  failed: RunRow;
  passing: RunRow;
  kind: Kind;
  prior_pass: RunRow | null;
  failures_between: number;
};

// Every failed run that a later successful run follows in its group, most
// recent failure first.
export function findCandidates(runs: RunRow[]): Candidate[] {
  const out: Candidate[] = [];
  for (const g of groupRuns(runs).values()) {
    let prior: RunRow | null = null;
    for (let i = 0; i < g.length; i++) {
      const r = g[i];
      if (r.conclusion === "success") {
        prior = r;
        continue;
      }
      const j = g.findIndex((x, k) => k > i && x.conclusion === "success");
      if (j < 0) continue;
      const passing = g[j];
      out.push({ failed: r, passing, kind: passing.head_sha === r.head_sha ? "rerun" : "fix", prior_pass: prior, failures_between: j - i - 1 });
    }
  }
  return out.sort((a, b) => -byCreation(a.failed, b.failed));
}

// Runs whose latest attempt succeeded after an earlier one: hidden reruns
// when attempt 1 failed, which takes a request to learn.
export function rerunAttempts(runs: RunRow[]): RunRow[] {
  return runs.filter((r) => r.run_attempt > 1 && r.conclusion === "success");
}

// ---- Runs older than the cached lists (cli/mine.ts --created-before) ----

// GitHub returns at most 1,000 runs for a list filtered by event and status,
// so older runs are listed window by window: each window lists the runs
// created at or before ("<=") a bound, the oldest cached run's created_at, so
// that runs created in the same second as that run and cut from the earlier
// list are not lost; repeats are dropped by ID. A window that did not move
// the oldest run is followed by one strictly before ("<") the same bound.
export type RunWindow = { before: string; op: "<=" | "<"; pages: number; total_count: number; done: boolean };

export const OLDER_LIMITS = { maxAgeDays: 90, logGoneInRow: 10 };

// The created filter of a window, as a query parameter.
export function createdParam(w: { before: string; op: "<=" | "<" }): string {
  return `created=${encodeURIComponent(w.op + w.before)}`;
}

// The window after `last`, given the oldest cached run's created_at.
export function nextWindow(oldest: string, last: RunWindow | null): { before: string; op: "<=" | "<" } {
  if (last !== null && last.before === oldest && last.op === "<=") return { before: oldest, op: "<" };
  return { before: oldest, op: "<=" };
}

// Why an event needs no further window after `w`, or null: its oldest run is
// older than the cutoff (the logs of older runs are gone), the window held
// every run before its bound (perWindow runs or fewer), or a "<" window did
// not move the oldest run.
export function windowStop(w: RunWindow, oldestAfter: string, cutoffMs: number, perWindow: number): string | null {
  if (Date.parse(oldestAfter) < cutoffMs) return `reached runs older than ${OLDER_LIMITS.maxAgeDays} days`;
  if (w.total_count <= perWindow) return "no older runs";
  if (w.op === "<" && oldestAfter === w.before) return "no older runs";
  return null;
}

// The event to list next: of those not done, the one whose oldest cached run
// is the most recent, so that the events go back in time together. null
// when every event is done.
export function laggingEvent(oldest: Record<string, string | null>, done: Record<string, boolean>): string | null {
  let pick: string | null = null;
  for (const [event, at] of Object.entries(oldest)) {
    if (done[event] || at === null) continue;
    if (pick === null || Date.parse(at) > Date.parse(oldest[pick]!)) pick = event;
  }
  return pick;
}

// Pairs in a row whose log was gone, after one more outcome: a gone log adds
// one, a log that was there (kept or unpreparable) resets the count, and a
// pair turned down before its log was asked for leaves it.
export function logGoneStreak(streak: number, outcome: string): number {
  if (outcome === "log_gone") return streak + 1;
  if (outcome === "kept" || outcome === "log_unpreparable") return 0;
  return streak;
}

export type JobRow = { id: number; name: string; conclusion: string | null };

// The failed job: the first job, in the API's order, that concluded failure.
export function firstFailedJob(jobs: JobRow[]): JobRow | null {
  return jobs.find((j) => j.conclusion === "failure") ?? null;
}

// The passing run's job of the same name, if it concluded success.
export function samePassingJob(name: string, jobs: JobRow[]): JobRow | null {
  return jobs.find((j) => j.name === name && j.conclusion === "success") ?? null;
}

export const COMPARE_LIMITS = { minCommits: 1, maxCommits: 5, maxFiles: 20 };

// What the filters read from a compare (GET /repos/{owner}/{repo}/compare/{base}...{head}).
export type CompareFacts = { status: string; ahead_by: number; behind_by: number; total_commits: number; files: number };

// Why a compare does not qualify, or null when it does: the head is ahead
// of the base and not behind, by 1 to 5 commits that change at most 20 files.
export function compareRejection(c: CompareFacts, limits = COMPARE_LIMITS): string | null {
  if (c.status !== "ahead" || c.behind_by !== 0) return `status:${c.status}`;
  if (c.total_commits < limits.minCommits || c.total_commits > limits.maxCommits) return "commits";
  if (c.files > limits.maxFiles) return "files";
  return null;
}

// One changed file of a compare.
export type CompareFile = { filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string };

// The files' patches as one text: a "diff --git" line per file, then its
// patch when GitHub gave one.
export function patchText(files: CompareFile[]): string {
  return files
    .map((f) => {
      const head = `diff --git a/${f.previous_filename ?? f.filename} b/${f.filename}`;
      return typeof f.patch === "string" && f.patch !== "" ? `${head}\n${f.patch.replace(/\n?$/, "\n")}` : `${head}\n`;
    })
    .join("");
}

// text cut to at most maxBytes of UTF-8, at the end of a line when one ends
// in that span, so that no line is cut short; otherwise at a character
// boundary.
export function cutText(text: string, maxBytes: number): { text: string; cut: boolean } {
  const b = Buffer.from(text, "utf8");
  if (b.length <= maxBytes) return { text, cut: false };
  const nl = b.lastIndexOf(0x0a, maxBytes - 1);
  if (nl >= 0) return { text: b.subarray(0, nl + 1).toString("utf8"), cut: true };
  let end = maxBytes;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--; // not inside a character
  return { text: b.subarray(0, end).toString("utf8"), cut: true };
}

// The first line of a commit message, with the account named by a pull
// request merge ("Merge pull request #12 from someone/branch") replaced by
// "[owner]": it is the pull request's author.
export function commitLine(message: string): string {
  return message.split("\n")[0].replace(/^(Merge pull request #\d+ from )[^\s/]+\//, "$1[owner]/");
}

// A commit of a compare: its SHA and the first line of its message.
export type CommitRecord = { sha: string; message: string };

// A compare as a pair records it. Commit messages and the patch are redacted
// with the log rules; the patch is the files' patches cut to 8 KB.
export type CompareRecord = {
  base: string;
  head: string;
  status: string;
  ahead_by: number;
  behind_by: number;
  commits: CommitRecord[];
  files: { filename: string; status: string; additions: number; deletions: number }[];
  patch: string;
  patch_bytes: number; // the files' patches before redaction and cutting
  patch_cut: boolean;
};

export const PATCH_BYTES = 8192;

// meta.json of a mined pair.
export type MinedPair = {
  split: "memory" | "eval";
  repo: string;
  workflow: { path: string | null; name: string | null };
  event: string;
  head_repository_fork: boolean;
  branch: string | null; // redacted
  kind: Kind;
  failed_run: { id: number; attempt: number; created_at: string; head_sha: string };
  failed_job: { id: number; name: string };
  passing_run: { id: number; created_at: string; head_sha: string };
  failures_between: number;
  fix: CompareRecord | null; // null for a rerun
  prior_pass: { run_id: number; head_sha: string; created_at: string } | null;
  prior_pass_compare: CompareRecord | null;
  prior_pass_compare_missing: string | null; // why there is no prior-pass compare
  log: { bytes: number; line_count: number; redactions: Record<string, number> };
  excerpt: { method: "aftergreen-select-v2"; budget: number; lines_shown: number; gaps: number };
  mined_at: string;
};

// What aftergreen-logprep -texts writes (Go: RedactedTexts in
// collector/cmd/aftergreen-logprep).
export type RedactedTexts = {
  rules: string;
  texts: { text: string; lines: number; redacted_lines: number; withheld_lines: number; too_long_lines: number }[];
};

// The HTTP status in what gh api writes to stderr when a request fails:
// "gh: Not Found (HTTP 404)", or "gh: HTTP 404" when the body is not JSON.
// 0 when there is none, as when the connection failed.
export function ghStatus(stderr: string): number {
  const m = /\bHTTP (\d{3})\b/.exec(stderr);
  return m ? Number(m[1]) : 0;
}

// A seeded random number generator (mulberry32), for reproducible samples.
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Up to n items in a seeded random order, at most perGroup from one group.
export function sample<T>(items: T[], n: number, perGroup: number, group: (x: T) => string, seed: number): T[] {
  const rand = seededRandom(seed);
  const order = items.map((x) => ({ x, r: rand() })).sort((a, b) => a.r - b.r);
  const taken = new Map<string, number>();
  const out: T[] = [];
  for (const { x } of order) {
    if (out.length === n) break;
    const g = group(x);
    if ((taken.get(g) ?? 0) >= perGroup) continue;
    taken.set(g, (taken.get(g) ?? 0) + 1);
    out.push(x);
  }
  return out;
}
