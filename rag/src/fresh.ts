// The fresh test set: the newest failed-then-fixed pairs of each eval
// repository as test cases, and each case's memory pool, that repository's
// earlier history. Nothing here touches the network or the disk.

import type { MinedPair } from "./mining.ts";
import type { PreparedLog } from "./types.ts";

// A kept pair (one per duplicate group) that can become a case. group is the
// failed run's pairing group (event, workflow, branch; for pull_request also
// the head repository); pr_branch, for a pull_request run, its head
// repository and branch.
export type CandidatePair = { id: string; meta: MinedPair; group: string; pr_branch: string | null; duplicates: string[] };

export const CASE_LIMITS = { perRepo: 10, perGroup: 2 };

const newestFirst = (a: CandidatePair, b: CandidatePair) => Date.parse(b.meta.failed_run.created_at) - Date.parse(a.meta.failed_run.created_at) || b.meta.failed_run.id - a.meta.failed_run.id;

// For each repository, the pairs with the newest failed runs, at most
// perGroup from one group and one from a pull request branch, until the
// repository has perRepo cases or runs out.
export function pickCases(pairs: CandidatePair[], limits = CASE_LIMITS): CandidatePair[] {
  const out: CandidatePair[] = [];
  const repos = [...new Set(pairs.map((p) => p.meta.repo))].sort();
  for (const repo of repos) {
    const groups = new Map<string, number>();
    const branches = new Set<string>();
    let n = 0;
    for (const p of pairs.filter((x) => x.meta.repo === repo).sort(newestFirst)) {
      if (n === limits.perRepo) break;
      if ((groups.get(p.group) ?? 0) >= limits.perGroup) continue;
      if (p.pr_branch !== null && branches.has(p.pr_branch)) continue;
      groups.set(p.group, (groups.get(p.group) ?? 0) + 1);
      if (p.pr_branch !== null) branches.add(p.pr_branch);
      out.push(p);
      n++;
    }
  }
  return out;
}

// A case's memory pool: the IDs of the same repository's eval-split records
// whose passing run (the fix) was created before the case's failed run,
// never the case itself or its duplicates. records holds one pair per
// duplicate group, as records are written.
export function memoryPool(c: CandidatePair, records: CandidatePair[]): string[] {
  const out = new Set([c.id, ...c.duplicates]);
  const failedAt = Date.parse(c.meta.failed_run.created_at);
  return records
    .filter((r) => r.meta.repo === c.meta.repo && r.meta.split === "eval" && !out.has(r.id) && Date.parse(r.meta.passing_run.created_at) < failedAt)
    .map((r) => r.id)
    .sort();
}

// One case of imports/fresh/cases.json.
export type FreshCase = {
  case_id: string; // <owner>__<repo>__<failed_run_id>, the pair's and its record's ID
  repo: string;
  event: string;
  kind: "fix" | "rerun";
  workflow: { path: string | null; name: string | null };
  job_name: string;
  failed_run: { id: number; created_at: string };
  passing_run: { id: number; created_at: string };
  duplicates: string[]; // pairs of the case's duplicate group, never in a memory pool
  memory_pool: string[]; // record IDs
};

// imports/fresh/cases.json.
export type FreshCases = {
  generated_at: string;
  rules: { cases: string; memory_pool: string };
  repos: string[];
  cases: FreshCase[];
};

export function freshCase(c: CandidatePair, records: CandidatePair[]): FreshCase {
  const m = c.meta;
  return {
    case_id: c.id,
    repo: m.repo,
    event: m.event,
    kind: m.kind,
    workflow: m.workflow,
    job_name: m.failed_job.name,
    failed_run: { id: m.failed_run.id, created_at: m.failed_run.created_at },
    passing_run: { id: m.passing_run.id, created_at: m.passing_run.created_at },
    duplicates: [...c.duplicates].sort(),
    memory_pool: memoryPool(c, records),
  };
}

// numbered.txt: every line of a prepared log as "<number>| <text>", with a
// marker for a line withheld by redaction or for its length.
export function numberedText(p: PreparedLog): string {
  return p.lines.map((l) => `${l.n}| ${typeof l.text === "string" ? l.text : `[line withheld: ${l.reason ?? "no text"}]`}\n`).join("");
}

// The smallest, median and largest of some sizes.
export function spread(sizes: number[]): { min: number; median: number; max: number } | null {
  if (sizes.length === 0) return null;
  const s = [...sizes].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return { min: s[0], median: s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2, max: s[s.length - 1] };
}

// imports/fresh/relevance.json: for each case, the records of its memory
// pool that share its root cause, marked from the raw pairs (excerpt error
// lines, fix commits, changed files) and the case's drafted label.
export type RelevanceFile = {
  generated_at: string;
  method: string;
  cases: Record<string, { pool: number; relevant: string[]; notes?: string }>;
};

// What is wrong with the relevance marks of some cases: a case left out, a
// case that is not in the set, or a mark outside the case's memory pool.
export function relevanceErrors(marks: Record<string, { relevant?: unknown }>, cases: FreshCase[]): string[] {
  const errors: string[] = [];
  const byId = new Map(cases.map((c) => [c.case_id, c]));
  for (const id of Object.keys(marks)) if (!byId.has(id)) errors.push(`${id}: not a case of the set`);
  for (const c of cases) {
    const m = marks[c.case_id];
    if (m === undefined) {
      errors.push(`${c.case_id}: no marks`);
      continue;
    }
    if (!Array.isArray(m.relevant) || m.relevant.some((x) => typeof x !== "string")) {
      errors.push(`${c.case_id}: relevant must be an array of record IDs`);
      continue;
    }
    const pool = new Set(c.memory_pool);
    const outside = m.relevant.filter((x) => !pool.has(x as string));
    if (outside.length > 0) errors.push(`${c.case_id}: ${outside.length} marked records are not in its memory pool`);
    if (new Set(m.relevant).size !== m.relevant.length) errors.push(`${c.case_id}: a record is marked twice`);
  }
  return errors;
}
