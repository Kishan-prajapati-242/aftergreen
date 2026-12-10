// Picks the fresh test set from the mined eval-split pairs and lays it out
// as LogDx-CI lays out its cases.
//
//   node cli/fresh-cases.ts [--force]
//
// For each eval repository, the kept pairs (one per duplicate group,
// src/memory/duplicates.ts) with the newest failed runs become cases, at
// most 2 per pairing group and one per pull request branch, until the
// repository has 10 (src/fresh.ts). A case's memory pool is the same
// repository's eval-split records whose passing run was created before the
// case's failed run, never the case itself or its duplicates.
//
// Written under imports/fresh (ignored by git), mode 0600:
//   cases.json, cases.json.sha256   the cases and their memory pools (FreshCases)
//   pools.md                        cases and memory-pool sizes per repository
//   cases/fresh/<case_id>/          raw.log, case.json (case_id, repo, line_count,
//                                   byte_size, workflow_name, job_name) and
//                                   numbered.txt (every prepared line, redacted)
//   drafting/<case_id>/             excerpt.txt (aftergreen-select-v2), fix.txt
//                                   and prior.txt, the inputs for drafting a label
// ground_truth.json is added to a case's folder once its label is drafted.
// The set is fixed before any label or model run: an existing cases.json is
// never replaced unless --force is given.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { freshCase, numberedText, pickCases, spread, type CandidatePair, type FreshCases } from "../src/fresh.ts";
import { groupDuplicates } from "../src/memory/duplicates.ts";
import { beforeSection, fixSection, pairId } from "../src/memory/record.ts";
import { groupKey, type CompareRecord, type MinedPair, type RunRow } from "../src/mining.ts";
import { sha256Hex } from "../src/prompt.ts";
import type { PreparedLog } from "../src/types.ts";
import { readJson, REPO, writeAtomic } from "./cases.ts";
import { loadPairs } from "./memory-records.ts";
import { MINING, PILOT } from "./mine.ts";
import { table } from "./score.ts";

export const FRESH = join(REPO, "imports", "fresh");

// The prior-pass compare with its patch, or why there is none.
function priorText(p: MinedPair): string {
  const c: CompareRecord | null = p.prior_pass_compare;
  if (c === null) return beforeSection(p) + "\n";
  return [
    beforeSection(p),
    c.patch_cut ? `Patch (cut short; ${c.patch_bytes} bytes in full):` : "Patch:",
    "<patch>",
    c.patch.replace(/\n$/, ""),
    "</patch>",
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { force: { type: "boolean", default: false } } });
  const casesPath = join(FRESH, "cases.json");
  if (existsSync(casesPath) && !values.force) throw new Error(`${casesPath} exists; the set is fixed (pass --force to pick it again)`);
  const evalRepos = PILOT.filter((p) => p.split === "eval").map((p) => p.repo).sort();

  const pairs = loadPairs();
  const byId = new Map(pairs.map((p) => [p.id, p]));
  const runs = new Map<number, RunRow>();
  for (const repo of evalRepos) {
    for (const event of ["push", "pull_request"]) {
      const path = join(MINING, repo.replace("/", "__"), `runs-${event}.json`);
      if (existsSync(path)) for (const r of readJson(path) as RunRow[]) runs.set(r.id, r);
    }
  }
  const candidates: CandidatePair[] = groupDuplicates(pairs.map((p) => p.meta))
    .filter((g) => g.kept.split === "eval")
    .map((g) => {
      const id = pairId(g.kept.repo, g.kept.failed_run.id);
      const run = runs.get(g.kept.failed_run.id);
      if (!run) throw new Error(`${id}: the failed run is not in the run lists`);
      const group = groupKey(run);
      if (group === null) throw new Error(`${id}: the failed run has no group`);
      return {
        id,
        meta: g.kept,
        group,
        pr_branch: run.event === "pull_request" ? JSON.stringify([run.head_repository_id, run.head_branch]) : null,
        duplicates: g.duplicates.map((d) => pairId(d.repo, d.failed_run.id)),
      };
    });
  const unknown = candidates.filter((c) => !evalRepos.includes(c.meta.repo));
  if (unknown.length > 0) throw new Error(`eval-split pairs from repositories outside the eval split: ${unknown.map((c) => c.id).join(", ")}`);

  const picked = pickCases(candidates);
  const file: FreshCases = {
    generated_at: new Date().toISOString(),
    rules: {
      cases:
        "per eval repository, the kept pairs (one per duplicate group) with the newest failed runs, at most 2 per pairing group (event, workflow, branch; for pull_request also the head repository) and one per pull request branch, up to 10",
      memory_pool: "the same repository's eval-split records whose passing run was created before the case's failed run, never the case itself or its duplicates",
    },
    repos: evalRepos,
    cases: picked.map((c) => freshCase(c, candidates)),
  };
  mkdirSync(FRESH, { recursive: true, mode: 0o700 });
  const text = JSON.stringify(file, null, 2) + "\n";
  writeAtomic(casesPath, text);
  const sha = await sha256Hex(text);
  writeAtomic(join(FRESH, "cases.json.sha256"), `${sha}  cases.json\n`);

  // The LogDx-CI layout and the drafting inputs.
  for (const d of ["cases", "drafting"]) rmSync(join(FRESH, d), { recursive: true, force: true });
  for (const c of file.cases) {
    const pair = byId.get(c.case_id)!;
    const caseDir = join(FRESH, "cases", "fresh", c.case_id);
    mkdirSync(caseDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(pair.dir, "raw.log"), join(caseDir, "raw.log"));
    const p: PreparedLog = readJson(join(pair.dir, "prepared.json"));
    const bytes = readFileSync(join(caseDir, "raw.log")).length;
    writeAtomic(
      join(caseDir, "case.json"),
      JSON.stringify({ case_id: c.case_id, repo: c.repo, line_count: p.line_count, byte_size: bytes, workflow_name: c.workflow.name ?? c.workflow.path ?? "", job_name: c.job_name }, null, 2) + "\n",
    );
    writeAtomic(join(caseDir, "numbered.txt"), numberedText(p));
    const draftDir = join(FRESH, "drafting", c.case_id);
    mkdirSync(draftDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(pair.dir, "excerpt.txt"), join(draftDir, "excerpt.txt"));
    writeAtomic(join(draftDir, "fix.txt"), fixSection(pair.meta) + "\n");
    writeAtomic(join(draftDir, "prior.txt"), priorText(pair.meta));
  }

  const rows = evalRepos.map((repo) => {
    const cs = file.cases.filter((c) => c.repo === repo);
    const s = spread(cs.map((c) => c.memory_pool.length));
    const kept = candidates.filter((c) => c.meta.repo === repo).length;
    return [repo, String(kept), String(cs.length), s ? String(s.min) : "-", s ? String(s.median) : "-", s ? String(s.max) : "-"];
  });
  const md = [
    "# Fresh test set: cases and memory pools",
    "",
    `Generated ${file.generated_at}. cases.json SHA-256 ${sha}.`,
    "",
    `Cases: ${file.rules.cases}. Memory pool: ${file.rules.memory_pool}.`,
    "",
    table(["repo", "kept eval pairs", "cases", "smallest pool", "median pool", "largest pool"], rows),
    "",
  ].join("\n");
  writeAtomic(join(FRESH, "pools.md"), md);
  console.log(md);
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
