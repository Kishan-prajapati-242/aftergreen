// Selection coverage of each context method, with no model run: the share of
// ground-truth evidence lines each method's context keeps.
//
//   node cli/coverage.ts --split tuning|test [--budget BYTES] [--logdx DIR]
//
// For the tuning split it prints and writes per-case values; for the test
// split only the means, so that no test case is looked at one by one. It
// writes imports/runs/coverage/<split>.md and <split>.json.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { contextStats, shownLines } from "../src/context.ts";
import { METHODS, methodContext } from "../src/select.ts";
import { buildLogprep, discoverCases, inGroup, PREPARED, prepare, readJson, RUNS, writeAtomic, type Group } from "./cases.ts";
import { fmt, mean, selectionCoverage, table, type GroundTruth } from "./score.ts";

function main(): void {
  const { values } = parseArgs({
    options: {
      split: { type: "string" },
      budget: { type: "string", default: "48000" },
      logdx: { type: "string", default: join(homedir(), "aftergreen-data", "LogDx") },
    },
  });
  const group = values.split as Group;
  if (group !== "tuning" && group !== "test") throw new Error("--split must be tuning or test");
  const budget = Number(values.budget);
  if (!Number.isInteger(budget) || budget < 0) throw new Error("--budget must be a non-negative integer");
  buildLogprep();
  mkdirSync(PREPARED, { recursive: true });
  const cases = discoverCases(resolve(values.logdx)).filter((c) => inGroup(c, group));

  const rows = cases.map((c) => {
    const p = prepare(c, budget);
    const gt: GroundTruth = readJson(join(c.dir, "ground_truth.json"));
    return {
      case_id: c.id,
      methods: Object.fromEntries(
        METHODS.map((m) => {
          const ctx = methodContext(m, p, budget);
          const st = contextStats(ctx);
          return [m, { coverage: selectionCoverage(gt, shownLines(ctx)), lines_shown: st.lines_shown, model_chars: st.model_chars }];
        }),
      ),
    };
  });

  const means = Object.fromEntries(
    METHODS.map((m) => [
      m,
      {
        coverage: mean(rows.map((r) => r.methods[m].coverage)),
        lines_shown: mean(rows.map((r) => r.methods[m].lines_shown)),
        max_lines_shown: Math.max(...rows.map((r) => r.methods[m].lines_shown)),
        model_chars: mean(rows.map((r) => r.methods[m].model_chars)),
      },
    ]),
  );
  const summary = { split: group, cases: cases.length, budget, written_at: new Date().toISOString(), means, ...(group === "tuning" ? { per_case: rows } : {}) };

  const md = [
    `# Selection coverage, ${group} split (${cases.length} cases, budget ${budget})`,
    "",
    "Coverage is the share of ground-truth evidence lines (evidence_spans and required_signals' evidence_lines) that the context keeps, averaged over cases that cite a line (n in parentheses).",
    "",
    table(
      ["method", "coverage", "mean lines shown", "max lines shown", "mean context chars"],
      METHODS.map((m) => [m, `${fmt(means[m].coverage.mean)} (${means[m].coverage.n})`, fmt(means[m].lines_shown.mean, 0), String(means[m].max_lines_shown), fmt(means[m].model_chars.mean, 0)]),
    ),
    "",
    ...(group === "tuning"
      ? ["## Per case", "", table(["case", ...METHODS], rows.map((r) => [r.case_id, ...METHODS.map((m) => fmt(r.methods[m].coverage))])), ""]
      : []),
  ].join("\n");
  const dir = join(RUNS, "coverage");
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, `${group}.json`), JSON.stringify(summary, null, 2) + "\n");
  writeAtomic(join(dir, `${group}.md`), md);
  console.log(md);
}

main();
