// LogDx-CI cases on disk, the tuning and test groups, and prepared logs.
//
// Tuning cases are those of cases/dev and cases/v2/dev; every other case is
// a test case. Only tuning cases may be looked at while a method is designed
// or tuned.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RedactedTexts } from "../src/mining.ts";
import type { PreparedLog } from "../src/types.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const COLLECTOR = join(REPO, "collector");
export const LOGPREP = join(COLLECTOR, "bin", "aftergreen-logprep");
export const PREPARED = join(REPO, "imports", "prepared");
export const RUNS = join(REPO, "imports", "runs");
export const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export type Group = "tuning" | "test";
export const GROUPS: Group[] = ["test", "tuning"];

export type Split = { label: string; folder: string; root: "logdx" | "logdx-v2"; split: string; casesDir: string; group: Group };

export const SPLITS: Split[] = [
  { label: "dev", folder: "dev", root: "logdx", split: "dev", casesDir: "cases", group: "tuning" },
  { label: "holdout", folder: "holdout", root: "logdx", split: "holdout", casesDir: "cases", group: "test" },
  { label: "stress", folder: "stress", root: "logdx", split: "stress", casesDir: "cases", group: "test" },
  { label: "v2/dev", folder: "v2/dev", root: "logdx-v2", split: "dev", casesDir: "cases/v2", group: "tuning" },
  { label: "v2/holdout", folder: "v2/holdout", root: "logdx-v2", split: "holdout", casesDir: "cases/v2", group: "test" },
  { label: "v2/stress", folder: "v2/stress", root: "logdx-v2", split: "stress", casesDir: "cases/v2", group: "test" },
];

export type Case = { id: string; split: Split; dir: string; lineCount: number };

export const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

export function writeAtomic(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

export function discoverCases(logdx: string): Case[] {
  const cases: Case[] = [];
  for (const split of SPLITS) {
    const dir = join(logdx, "cases", split.folder);
    for (const name of readdirSync(dir).sort()) {
      const caseDir = join(dir, name);
      if (name.startsWith("_") || name.startsWith(".") || !statSync(caseDir).isDirectory()) continue;
      if (!NAME_RE.test(name)) throw new Error(`unexpected case folder name in ${split.label}`);
      for (const f of ["raw.log", "case.json", "ground_truth.json"]) {
        if (!existsSync(join(caseDir, f))) throw new Error(`${split.label}/${name}: ${f} is missing`);
      }
      const meta = readJson(join(caseDir, "case.json"));
      if (meta.case_id !== name || !Number.isInteger(meta.line_count)) throw new Error(`${split.label}/${name}: case.json does not match its folder`);
      cases.push({ id: name, split, dir: caseDir, lineCount: meta.line_count });
    }
  }
  const ids = new Set(cases.map((c) => c.id));
  if (ids.size !== cases.length) throw new Error("two splits hold cases with the same ID");
  return cases;
}

export function inGroup(c: Case, group: Group | "all"): boolean {
  return group === "all" || c.split.group === group;
}

export function buildLogprep(): void {
  execFileSync("go", ["build", "-o", LOGPREP, "./cmd/aftergreen-logprep"], { cwd: COLLECTOR, env: { ...process.env, GOTOOLCHAIN: "local" }, stdio: "inherit" });
}

// The case's prepared log, made once by aftergreen-logprep and reused.
export function prepare(c: Case, budget: number): PreparedLog {
  const path = join(PREPARED, `${c.id}.json`);
  if (!existsSync(path)) {
    execFileSync(LOGPREP, ["-budget", String(budget), "-out", path, join(c.dir, "raw.log")], { stdio: ["ignore", "ignore", "inherit"] });
  }
  const p: PreparedLog = readJson(path);
  if (p.budget !== budget) throw new Error(`imports/prepared/${c.id}.json was made with budget ${p.budget}, not ${budget}; remove it to prepare again`);
  if (p.lines.some((l) => typeof l.text === "string" && typeof l.cost !== "number")) {
    throw new Error(`imports/prepared/${c.id}.json has no line costs; remove it to prepare again`);
  }
  return p;
}

// aftergreen-logprep -texts on the given strings, through files in dir (under
// imports/): each string cleaned and redacted with the log rules.
export function redact(dir: string, texts: string[]): { rules: string; texts: string[] } {
  const inPath = join(dir, ".texts-in.json");
  const outPath = join(dir, ".texts-out.json");
  rmSync(outPath, { force: true });
  writeAtomic(inPath, JSON.stringify(texts));
  try {
    execFileSync(LOGPREP, ["-texts", "-out", outPath, inPath], { stdio: ["ignore", "ignore", "inherit"] });
    const r: RedactedTexts = readJson(outPath);
    if (r.texts.length !== texts.length) throw new Error("aftergreen-logprep -texts returned another number of texts");
    return { rules: r.rules, texts: r.texts.map((t) => t.text) };
  } finally {
    rmSync(inPath, { force: true });
    rmSync(outPath, { force: true });
  }
}
