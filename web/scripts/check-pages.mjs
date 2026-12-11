// check-pages.mjs [DIST]: checks the production build before it is published
// to GitHub Pages, and lists it. The Pages workflow runs it on web/dist before
// the upload; `npm run check:pages` runs it locally. It exits 1 unless:
//  - every entry is a directory or a regular file with one link, with no
//    hidden name (upload-pages-artifact follows links when it packs, so a link
//    would publish its target), and the files are exactly index.html,
//    favicon.svg and assets/NAME-HASH.{js,css,wasm,woff2,woff};
//  - index.html has exactly one Content-Security-Policy, first in its head and
//    equal to the policy below, no inline script, and every src and href in
//    it under the base, /aftergreen/;
//  - no file names a source map;
//  - no file holds a path of the machine that built it (the repository, this
//    folder, GOROOT, GOMODCACHE or GOCACHE, found at run time, and the home
//    folder where the synthetic data does not hold it), the shape of a
//    credential, or an evaluation question, diagnosis, reason, note, about
//    text or category definition of 12 characters or more from
//    eval/retrieval, ignoring case, other than one the synthetic example's
//    inputs hold themselves;
//  - no file holds the hosted build's account client: its API paths, its
//    CSRF header or its cookies' names (the Pages build has no account and
//    makes no API request).
// A finding names the file, the rule and where; it never prints the text it
// found, since the workflow's log is public. On GitHub's runners the home
// folder is /home/runner, which the synthetic example's simulated logs hold,
// so there it is not a rule.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "/aftergreen/";
// The policy vite.config.ts writes. This is a copy on purpose: a config that
// weakens the policy fails here too, in the workflow, which runs no tests.
const POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const ASSET = /^assets\/[a-z0-9-]+-[A-Za-z0-9_-]{8}\.(js|css|wasm|woff2|woff)$/;
const TOP_FILES = new Set(["index.html", "favicon.svg"]);
const PAGES_LIMIT = 1_000_000_000;

const web = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(web, "..");
const dist = resolve(process.argv[2] ?? join(web, "dist"));
const problems = [];
const files = [];

// Every entry, without following links.
function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const rel = relative(dist, path).split(sep).join("/");
    const st = lstatSync(path);
    if (name.startsWith(".")) problems.push(`${rel}: a hidden name`);
    if (st.isSymbolicLink()) problems.push(`${rel}: a symbolic link`);
    else if (st.isDirectory()) {
      if (rel !== "assets") problems.push(`${rel}: an unexpected folder`);
      walk(path);
    } else if (st.isFile()) {
      if (st.nlink !== 1) problems.push(`${rel}: a hard link`);
      if (!TOP_FILES.has(rel) && !ASSET.test(rel)) problems.push(`${rel}: an unexpected file`);
      files.push({ rel, path, size: st.size });
    } else problems.push(`${rel}: neither a file nor a folder`);
  }
}
const top = lstatSync(dist, { throwIfNoEntry: false });
if (!top?.isDirectory()) {
  console.error(`check-pages: ${dist} is not a folder`);
  process.exit(2);
}
walk(dist);
for (const want of TOP_FILES) if (!files.some((f) => f.rel === want)) problems.push(`${want}: missing`);
for (const ext of ["js", "css", "wasm"]) if (!files.some((f) => f.rel.endsWith(`.${ext}`))) problems.push(`assets: no .${ext} file`);
if (files.filter((f) => f.rel.endsWith(".wasm")).length > 1) problems.push("assets: more than one .wasm file");

// index.html: the policy, scripts and every address it names.
const index = files.find((f) => f.rel === "index.html");
if (index) {
  const html = readFileSync(index.path, "utf8");
  const head = /<head>\s*([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
  const metas = html.match(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/gi) ?? [];
  if (metas.length !== 1) problems.push(`index.html: ${metas.length} Content-Security-Policy elements, not 1`);
  else {
    if (!head.startsWith(metas[0])) problems.push("index.html: the Content-Security-Policy is not first in the head");
    if (/content="([^"]*)"/.exec(metas[0])?.[1] !== POLICY) problems.push("index.html: the Content-Security-Policy differs from the expected policy");
  }
  if (/<script(?![^>]*\ssrc=)[^>]*>/i.test(html)) problems.push("index.html: an inline script");
  let n = 0;
  for (const m of html.matchAll(/\s(src|href)="([^"]*)"/gi)) {
    n++;
    if (!m[2].startsWith(BASE)) problems.push(`index.html: a ${m[1]} outside ${BASE}`);
  }
  if (n === 0) problems.push("index.html: no src or href");
}

// Paths of the machine that built it, found at run time.
function goEnv(name) {
  try {
    return execFileSync("go", ["env", name], { cwd: web, encoding: "utf8", env: { ...process.env, GOTOOLCHAIN: "local" } }).trim();
  } catch {
    return "";
  }
}
const machinePaths = [
  ["the repository's path", repo],
  ["this folder's path", dist],
  ["GOROOT", goEnv("GOROOT")],
  ["GOMODCACHE", goEnv("GOMODCACHE")],
  ["GOCACHE", goEnv("GOCACHE")],
].filter(([, p]) => p.length >= 8);
const skippedGo = ["GOROOT", "GOMODCACHE", "GOCACHE"].filter((n) => !machinePaths.some(([m]) => m === n));

// Credentials, by their whole shape: a prefix alone also appears in the
// redaction rules compiled into the WebAssembly file.
const SHAPES = [
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}/g],
  ["a GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{22,}/g],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["a private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["a JSON web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./g],
];

// Evaluation texts, except those that the synthetic example's inputs hold.
const LABEL_FIELDS = new Set(["question", "diagnosis", "reason", "note", "about"]);
const labels = [];
function collect(o, where, key, parent, file) {
  if (Array.isArray(o)) o.forEach((v, i) => collect(v, `${where}/${i}`, key, parent, file));
  else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) collect(v, `${where}/${k}`, k, key, file);
  else if (typeof o === "string" && o.length >= 12 && (LABEL_FIELDS.has(key) || parent === "categories")) labels.push({ text: o.toLowerCase(), where: `${file}${where}` });
}
for (const file of ["queries.json", "matches.json"]) collect(JSON.parse(readFileSync(join(repo, "eval", "retrieval", file), "utf8")), "", "", "", file);
const examples = join(web, "src", "lib", "examples");
const exampleText = readdirSync(examples)
  .filter((n) => /^case-[a-z]-(failed|baseline|supplement)\.json$/.test(n))
  .map((n) => readFileSync(join(examples, n), "utf8").toLowerCase())
  .join("\n");
const searched = labels.filter((l) => !exampleText.includes(l.text));
if (labels.length === 0) problems.push("eval/retrieval: no evaluation texts were read");

// The home folder, unless the synthetic data that the build bundles (the
// example's inputs and the demo views) holds it, as it holds /home/runner.
const views = join(web, "src", "lib", "demo", "views");
const synthetic = [
  ...readdirSync(examples).filter((n) => n.endsWith(".json")).map((n) => join(examples, n)),
  ...readdirSync(views).filter((n) => n.endsWith(".json")).map((n) => join(views, n)),
]
  .map((p) => readFileSync(p, "utf8"))
  .join("\n");
const home = homedir();
const homeRule = home.length >= 8 && !synthetic.includes(home);
if (homeRule) machinePaths.push(["the home folder", home]);

// The hosted build's account client and its pages, lowercased
// (web/src/lib/account.ts, web/src/components/account/,
// contracts/ts/account-api-v0.ts).
const ACCOUNT_MARKERS = [
  "/api/me",
  "/api/auth/",
  "/api/investigations",
  "/api/profile",
  "x-aftergreen-csrf",
  "aftergreen-session",
  "aftergreen-sign-in",
  "x-aftergreen-log-",
  "/run/authorize",
  "/log/authorize",
  "raw text, not an evidence bundle",
];

let total = 0;
const listing = [];
for (const f of files) {
  const bytes = readFileSync(f.path);
  total += bytes.length;
  listing.push(`${createHash("sha256").update(bytes).digest("hex")}  ${String(bytes.length).padStart(9)}  ${f.rel}`);
  const latin1 = bytes.toString("latin1");
  if (/sourceMappingURL/.test(latin1)) problems.push(`${f.rel}: a source map comment`);
  for (const [what, p] of machinePaths) {
    const at = bytes.indexOf(Buffer.from(p, "utf8"));
    if (at >= 0) problems.push(`${f.rel}: ${what}, at byte ${at}`);
  }
  for (const [what, re] of SHAPES) {
    re.lastIndex = 0;
    const m = re.exec(latin1);
    if (m) problems.push(`${f.rel}: ${what}, at byte ${m.index}`);
  }
  const lower = bytes.toString("utf8").toLowerCase();
  for (const l of searched) if (lower.includes(l.text)) problems.push(`${f.rel}: the evaluation text at ${l.where}`);
  for (const marker of ACCOUNT_MARKERS) if (lower.includes(marker)) problems.push(`${f.rel}: the account client (${marker})`);
}
if (total > PAGES_LIMIT) problems.push(`the artifact is ${total} bytes, over the Pages limit of 1 GB`);

console.log(listing.join("\n"));
console.log(`${files.length} files, ${total} bytes`);
console.log(
  `rules: ${machinePaths.length} machine paths${skippedGo.length ? ` (no go on PATH, so not ${skippedGo.join(", ")})` : ""}${homeRule ? "" : " (not the home folder, which the synthetic data holds)"}, ${SHAPES.length} credential shapes, ${searched.length} evaluation texts (${labels.length - searched.length} held by the example's inputs are not searched), ${ACCOUNT_MARKERS.length} account client markers`,
);
if (problems.length) {
  console.log(`check-pages: ${problems.length} ${problems.length === 1 ? "problem" : "problems"}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log("check-pages: the artifact passes every rule");
