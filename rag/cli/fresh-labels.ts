// Checks the fresh test set's drafted labels and gathers what was drafted
// around them.
//
//   node cli/fresh-labels.ts [--review] [--relevance]
//
// Every case of imports/fresh/cases.json is checked: its ground_truth.json
// against LogDx-CI's schema, and every line and signal it cites against the
// case's numbered.txt (src/label.ts). Output names fields and line numbers,
// never a label's text. Written under imports/fresh:
//   labels-check.json   errors and warnings per case
//   label-summary.md    labels by category and repository, check results,
//                       and with relevance.json the marked records per case
// --review joins review/<case_id>.md, one section per case, into review.md:
// numbered, in the order of cases.json, unknown-category cases last.
// --relevance joins relevance/*.json (case ID: { relevant, notes }) into
// relevance.json, after checking every mark is in the case's memory pool.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { relevanceErrors, type FreshCases, type RelevanceFile } from "../src/fresh.ts";
import { checkLabel, GT_CATEGORIES, parseNumbered, type Label, type LabelCheck } from "../src/label.ts";
import { readJson, writeAtomic } from "./cases.ts";
import { FRESH } from "./fresh-cases.ts";
import { table } from "./score.ts";

type CaseCheck = LabelCheck & { case_id: string; repo: string; present: boolean; category: string | null };

function main(): void {
  const { values } = parseArgs({ options: { review: { type: "boolean", default: false }, relevance: { type: "boolean", default: false } } });
  const set: FreshCases = readJson(join(FRESH, "cases.json"));
  const checks: CaseCheck[] = set.cases.map((c) => {
    const dir = join(FRESH, "cases", "fresh", c.case_id);
    const gtPath = join(dir, "ground_truth.json");
    if (!existsSync(gtPath)) return { case_id: c.case_id, repo: c.repo, present: false, category: null, errors: ["ground_truth.json is missing"], warnings: [] };
    let gt: unknown;
    try {
      gt = JSON.parse(readFileSync(gtPath, "utf8"));
    } catch {
      return { case_id: c.case_id, repo: c.repo, present: true, category: null, errors: ["ground_truth.json is not JSON"], warnings: [] };
    }
    const lineCount = readJson(join(dir, "case.json")).line_count;
    const r = checkLabel(gt, parseNumbered(readFileSync(join(dir, "numbered.txt"), "utf8")), lineCount);
    const category = (gt as Partial<Label>).root_cause?.category ?? null;
    return { case_id: c.case_id, repo: c.repo, present: true, category: typeof category === "string" ? category : null, ...r };
  });
  for (const c of checks) {
    console.log(`${c.case_id}: ${c.errors.length === 0 ? "ok" : `${c.errors.length} errors`}${c.warnings.length ? `, ${c.warnings.length} warnings` : ""}`);
    for (const e of c.errors) console.log(`  error: ${e}`);
    for (const w of c.warnings) console.log(`  warning: ${w}`);
  }
  writeAtomic(join(FRESH, "labels-check.json"), JSON.stringify(checks, null, 2) + "\n");

  let relevance: RelevanceFile | null = null;
  if (values.relevance) {
    const dir = join(FRESH, "relevance");
    const marks: Record<string, { relevant?: unknown; notes?: unknown }> = {};
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
      for (const [id, m] of Object.entries(readJson(join(dir, f)) as Record<string, any>)) {
        if (id in marks) throw new Error(`${f}: ${id} is marked in two files`);
        marks[id] = m;
      }
    }
    const errors = relevanceErrors(marks, set.cases);
    if (errors.length > 0) throw new Error(`relevance marks:\n${errors.join("\n")}`);
    relevance = {
      generated_at: new Date().toISOString(),
      method: "marked per case from the raw pairs of its memory pool (excerpt error lines, fix commits, changed files) and the case's drafted label; no record was read",
      cases: Object.fromEntries(
        set.cases.map((c) => {
          const m = marks[c.case_id] as { relevant: string[]; notes?: unknown };
          return [c.case_id, { pool: c.memory_pool.length, relevant: [...m.relevant].sort(), ...(typeof m.notes === "string" ? { notes: m.notes } : {}) }];
        }),
      ),
    };
    writeAtomic(join(FRESH, "relevance.json"), JSON.stringify(relevance, null, 2) + "\n");
    console.log(`wrote ${join(FRESH, "relevance.json")}`);
  } else if (existsSync(join(FRESH, "relevance.json"))) relevance = readJson(join(FRESH, "relevance.json"));

  if (values.review) {
    const missing = set.cases.filter((c) => !existsSync(join(FRESH, "review", `${c.case_id}.md`)));
    if (missing.length > 0) throw new Error(`no review section for ${missing.map((c) => c.case_id).join(", ")}`);
    const cat = new Map(checks.map((c) => [c.case_id, c.category]));
    const ordered = [...set.cases.filter((c) => cat.get(c.case_id) !== "unknown"), ...set.cases.filter((c) => cat.get(c.case_id) === "unknown")];
    const md = [
      "# Fresh test set: drafted labels to check",
      "",
      `${ordered.length} cases, one section each; unknown-category cases come last. The labels are drafts until they are checked.`,
      "",
      ...ordered.flatMap((c, i) => [`## ${i + 1}. ${c.case_id}`, "", readFileSync(join(FRESH, "review", `${c.case_id}.md`), "utf8").trim(), ""]),
    ].join("\n");
    writeAtomic(join(FRESH, "review.md"), md);
    console.log(`wrote ${join(FRESH, "review.md")} (${ordered.length} sections)`);
  }

  // label-summary.md: counts only.
  const repos = set.repos;
  const present = checks.filter((c) => c.present);
  const cats = [...GT_CATEGORIES].filter((k) => present.some((c) => c.category === k));
  const md = [
    "# Fresh test set: label summary",
    "",
    `${set.cases.length} cases; ${present.length} with a ground_truth.json; ${checks.filter((c) => c.present && c.errors.length === 0).length} pass the check; ${present.filter((c) => c.category === "unknown").length} in category unknown.`,
    "",
    "## Labels by category and repository",
    "",
    table(["category", ...repos, "all"], cats.map((k) => [k, ...repos.map((r) => String(present.filter((c) => c.repo === r && c.category === k).length)), String(present.filter((c) => c.category === k).length)])),
    "",
    "## Check",
    "",
    table(
      ["case", "label", "errors", "warnings"],
      checks.map((c) => [c.case_id, c.present ? "present" : "missing", String(c.errors.length), String(c.warnings.length)]),
    ),
    "",
    ...(relevance
      ? [
          "## Relevance marks",
          "",
          "Records of each case's memory pool marked as sharing its root cause.",
          "",
          table(["case", "memory pool", "marked relevant"], set.cases.map((c) => [c.case_id, String(relevance!.cases[c.case_id]?.pool ?? "-"), String(relevance!.cases[c.case_id]?.relevant.length ?? "-")])),
          "",
          `Cases with at least one marked record: ${set.cases.filter((c) => (relevance!.cases[c.case_id]?.relevant.length ?? 0) > 0).length} of ${set.cases.length}.`,
          "",
        ]
      : []),
  ].join("\n");
  writeAtomic(join(FRESH, "label-summary.md"), md);
  console.log(`wrote ${join(FRESH, "label-summary.md")}`);
}

if (process.argv[1] === import.meta.filename) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
