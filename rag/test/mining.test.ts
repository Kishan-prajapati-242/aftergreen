import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commitLine,
  compareRejection,
  createdParam,
  ghStatus,
  cutText,
  findCandidates,
  firstFailedJob,
  groupRuns,
  laggingEvent,
  logGoneStreak,
  nextWindow,
  patchText,
  rerunAttempts,
  runRow,
  samePassingJob,
  sample,
  windowStop,
  type RunRow,
  type RunWindow,
} from "../src/mining.ts";

let nextId = 1;
// A push run of workflow 7 on main, created at minute `at`.
function run(at: number, conclusion: string | null, sha: string, over: Partial<RunRow> = {}): RunRow {
  const id = nextId++;
  return {
    id,
    workflow_id: 7,
    path: ".github/workflows/ci.yml",
    event: "push",
    conclusion,
    head_branch: "main",
    head_sha: sha,
    run_number: id,
    run_attempt: 1,
    created_at: new Date(Date.UTC(2026, 11, 1, 0, at)).toISOString(),
    head_repository_id: 1,
    head_repository_fork: false,
    ...over,
  };
}

const pairsOf = (runs: RunRow[]) => findCandidates(runs).map((c) => [c.failed.id, c.passing.id, c.kind, c.prior_pass?.id ?? null, c.failures_between]);

test("a run list trims to what pairing needs, and a head repository other than the repository is a fork", () => {
  const api = { id: 5, workflow_id: 7, path: ".github/workflows/ci.yml", event: "pull_request", conclusion: "failure", head_branch: "fix", head_sha: "a", run_number: 3, run_attempt: 2, created_at: "2026-12-01T00:00:00Z", head_repository: { id: 99 }, actor: { login: "someone" } };
  assert.deepEqual(runRow(api, 1), { id: 5, workflow_id: 7, path: ".github/workflows/ci.yml", event: "pull_request", conclusion: "failure", head_branch: "fix", head_sha: "a", run_number: 3, run_attempt: 2, created_at: "2026-12-01T00:00:00Z", head_repository_id: 99, head_repository_fork: true });
  assert.equal(runRow({ ...api, head_repository: { id: 1 } }, 1).head_repository_fork, false);
  assert.equal(runRow({ ...api, head_repository: null }, 1).head_repository_id, null);
});

test("runs group by event, workflow and branch, and pull_request runs also by head repository", () => {
  const runs = [
    run(1, "failure", "a"),
    run(2, "success", "b", { head_branch: "dev" }),
    run(3, "success", "c", { workflow_id: 8 }),
    run(4, "failure", "d", { event: "pull_request", head_branch: "main", head_repository_id: 2, head_repository_fork: true }),
    run(5, "success", "e", { event: "pull_request", head_branch: "main", head_repository_id: 3, head_repository_fork: true }),
    run(6, "success", "f", { event: "pull_request", head_branch: "main", head_repository_id: null, head_repository_fork: true }),
  ];
  assert.equal(groupRuns(runs).size, 5, "a pull_request run with no head repository is left out");
  assert.deepEqual(pairsOf(runs), [], "no failure is followed by a success in its own group");
  // The same head repository and branch: they pair.
  const pr = [run(1, "failure", "a", { event: "pull_request", head_repository_id: 2 }), run(2, "success", "b", { event: "pull_request", head_repository_id: 2 })];
  assert.equal(pairsOf(pr).length, 1);
});

test("a group is ordered by created_at, then run_number, whatever the list order", () => {
  const f = run(10, "failure", "a", { run_number: 50 });
  const s = run(10, "success", "b", { run_number: 51 }); // same minute: run_number decides
  const early = run(5, "success", "c");
  assert.deepEqual(pairsOf([s, f, early]), [[f.id, s.id, "fix", early.id, 0]]);
  const [g] = groupRuns([s, f, early]).values();
  assert.deepEqual(g.map((r) => r.id), [early.id, f.id, s.id]);
});

test("cancelled, skipped, neutral and unfinished runs are passed over, never paired", () => {
  const f = run(1, "failure", "a");
  const runs = [f, run(2, "cancelled", "b"), run(3, "skipped", "c"), run(4, "neutral", "d"), run(5, "timed_out", "e"), run(6, null, "x")];
  assert.deepEqual(pairsOf(runs), []);
  const s = run(7, "success", "g");
  assert.deepEqual(pairsOf([...runs, s]), [[f.id, s.id, "fix", null, 0]]);
});

test("every failed run pairs with the next success; the prior pass is the last success before it", () => {
  const p = run(1, "success", "p");
  const f1 = run(2, "failure", "a");
  const f2 = run(3, "failure", "b");
  const s = run(4, "success", "c");
  const f3 = run(5, "failure", "d"); // nothing passes after it
  assert.deepEqual(pairsOf([p, f1, f2, s, f3]), [
    [f2.id, s.id, "fix", p.id, 0],
    [f1.id, s.id, "fix", p.id, 1],
  ]);
});

test("a pair on the same commit is a rerun", () => {
  const f = run(1, "failure", "same");
  const s = run(2, "success", "same");
  assert.deepEqual(pairsOf([f, s]), [[f.id, s.id, "rerun", null, 0]]);
});

test("candidates come most recent failure first, across groups", () => {
  const a = [run(1, "failure", "a"), run(2, "success", "b")];
  const b = [run(5, "failure", "c", { head_branch: "dev" }), run(6, "success", "d", { head_branch: "dev" })];
  assert.deepEqual(findCandidates([...a, ...b]).map((c) => c.failed.id), [b[0].id, a[0].id]);
});

test("runs that succeeded on a later attempt are the hidden-rerun candidates", () => {
  const r = [run(1, "success", "a", { run_attempt: 2 }), run(2, "failure", "b", { run_attempt: 3 }), run(3, "success", "c")];
  assert.deepEqual(rerunAttempts(r).map((x) => x.id), [r[0].id]);
});

test("the failed job is the first that failed; the passing run needs the same job passing", () => {
  const jobs = [
    { id: 1, name: "lint", conclusion: "success" },
    { id: 2, name: "test (3.12)", conclusion: "failure" },
    { id: 3, name: "build", conclusion: "failure" },
  ];
  assert.equal(firstFailedJob(jobs)?.id, 2);
  assert.equal(firstFailedJob([{ id: 4, name: "x", conclusion: "cancelled" }]), null);
  assert.equal(samePassingJob("test (3.12)", [{ id: 5, name: "test (3.12)", conclusion: "success" }])?.id, 5);
  assert.equal(samePassingJob("test (3.12)", [{ id: 6, name: "test (3.12)", conclusion: "skipped" }]), null);
  assert.equal(samePassingJob("test (3.12)", [{ id: 7, name: "test (3.13)", conclusion: "success" }]), null);
});

test("a fix compare must be ahead by 1 to 5 commits with at most 20 files", () => {
  const ok = { status: "ahead", ahead_by: 2, behind_by: 0, total_commits: 2, files: 3 };
  assert.equal(compareRejection(ok), null);
  assert.equal(compareRejection({ ...ok, total_commits: 5, ahead_by: 5, files: 20 }), null);
  assert.equal(compareRejection({ ...ok, status: "diverged", behind_by: 3 }), "status:diverged");
  assert.equal(compareRejection({ ...ok, status: "behind", ahead_by: 0, behind_by: 2 }), "status:behind");
  assert.equal(compareRejection({ ...ok, status: "identical", ahead_by: 0, total_commits: 0 }), "status:identical");
  assert.equal(compareRejection({ ...ok, behind_by: 1 }), "status:ahead");
  assert.equal(compareRejection({ ...ok, total_commits: 0 }), "commits");
  assert.equal(compareRejection({ ...ok, total_commits: 6 }), "commits");
  assert.equal(compareRejection({ ...ok, files: 21 }), "files");
});

test("patches join with a diff line per file, and cuts end at a line", () => {
  const text = patchText([
    { filename: "a.py", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-x\n+y" },
    { filename: "b.png", status: "added", additions: 0, deletions: 0 },
    { filename: "c.go", previous_filename: "old.go", status: "renamed", additions: 0, deletions: 0, patch: "" },
  ]);
  assert.equal(text, "diff --git a/a.py b/a.py\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b.png b/b.png\ndiff --git a/old.go b/c.go\n");
  assert.deepEqual(cutText("abc\ndef\n", 100), { text: "abc\ndef\n", cut: false });
  assert.deepEqual(cutText("abc\ndef\n", 6), { text: "abc\n", cut: true });
  // No line end in the span: cut at a character boundary, never inside "é".
  assert.deepEqual(cutText("aé", 2), { text: "a", cut: true });
});

test("a sample is the same for the same seed, with at most perGroup per group", () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ repo: `r${i % 5}`, id: i }));
  const a = sample(items, 8, 2, (x) => x.repo, 1);
  assert.deepEqual(a, sample(items, 8, 2, (x) => x.repo, 1));
  assert.notDeepEqual(a, sample(items, 8, 2, (x) => x.repo, 2));
  assert.equal(a.length, 8);
  for (const g of ["r0", "r1", "r2", "r3", "r4"]) assert.ok(a.filter((x) => x.repo === g).length <= 2);
  assert.equal(sample(items, 20, 2, (x) => x.repo, 1).length, 10, "five groups of two");
});

test("a commit keeps its first line, without the account a pull request merge names", () => {
  assert.equal(commitLine("Fix the parser (#12)\n\nCo-authored-by: A <a@example.com>"), "Fix the parser (#12)");
  assert.equal(commitLine("Merge pull request #53 from someone/fix-cache\n\nFix cache"), "Merge pull request #53 from [owner]/fix-cache");
  assert.equal(commitLine("Merge branch 'main' into fix"), "Merge branch 'main' into fix");
});

test("gh's error line gives the HTTP status, with or without a message", () => {
  assert.equal(ghStatus("gh: Not Found (HTTP 404)\n"), 404);
  assert.equal(ghStatus("gh: HTTP 404"), 404);
  assert.equal(ghStatus("gh: Gone (HTTP 410)"), 410);
  assert.equal(ghStatus("error connecting to api.github.com"), 0);
  assert.equal(ghStatus("the response contains terminal escape sequences"), 0);
});

test("an older window starts at the oldest cached run, at or before it, then strictly before it if the oldest did not move", () => {
  const oldest = "2026-11-07T08:42:10Z";
  assert.deepEqual(nextWindow(oldest, null), { before: oldest, op: "<=" });
  const w: RunWindow = { before: oldest, op: "<=", pages: 10, total_count: 2500, done: true };
  assert.deepEqual(nextWindow(oldest, w), { before: oldest, op: "<" });
  assert.deepEqual(nextWindow("2026-11-01T00:00:00Z", w), { before: "2026-11-01T00:00:00Z", op: "<=" });
  assert.equal(createdParam({ before: oldest, op: "<=" }), "created=%3C%3D2026-11-07T08%3A42%3A10Z");
  assert.equal(createdParam({ before: oldest, op: "<" }), "created=%3C2026-11-07T08%3A42%3A10Z");
});

test("an event's older windows stop at the age cutoff, when a window held every older run, or when a strict window did not move", () => {
  const cutoff = Date.parse("2026-09-10T00:00:00Z");
  const w = (over: Partial<RunWindow>): RunWindow => ({ before: "2026-11-07T08:42:10Z", op: "<=", pages: 10, total_count: 2500, done: true, ...over });
  assert.equal(windowStop(w({}), "2026-10-01T00:00:00Z", cutoff, 1000), null);
  assert.equal(windowStop(w({}), "2026-09-09T23:59:59Z", cutoff, 1000), "reached runs older than 90 days");
  assert.equal(windowStop(w({ total_count: 1000 }), "2026-10-01T00:00:00Z", cutoff, 1000), "no older runs");
  assert.equal(windowStop(w({ op: "<" }), "2026-11-07T08:42:10Z", cutoff, 1000), "no older runs");
  assert.equal(windowStop(w({ op: "<=" }), "2026-11-07T08:42:10Z", cutoff, 1000), null, "a window at or before the bound gets a strict one next");
});

test("the next event to list is the one whose oldest cached run is the most recent", () => {
  const oldest = { push: "2026-10-23T06:36:05Z", pull_request: "2026-12-01T22:58:52Z" };
  assert.equal(laggingEvent(oldest, {}), "pull_request");
  assert.equal(laggingEvent(oldest, { pull_request: true }), "push");
  assert.equal(laggingEvent(oldest, { pull_request: true, push: true }), null);
  assert.equal(laggingEvent({ push: null, pull_request: "2026-12-01T22:58:52Z" }, {}), "pull_request", "an event with no cached run has nothing to go back from");
});

test("gone logs count in a row; a log that was there resets the count, and a pair turned down earlier leaves it", () => {
  let n = 0;
  for (const o of ["log_gone", "log_gone", "compare_rejected", "no_failed_job", "log_gone"]) n = logGoneStreak(n, o);
  assert.equal(n, 3);
  assert.equal(logGoneStreak(n, "kept"), 0);
  assert.equal(logGoneStreak(n, "log_unpreparable"), 0);
});
