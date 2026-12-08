// check-bundles.mjs: checks what a deployment would upload, without
// deploying. `npm run check:bundles` first runs this with --config-only (the
// configuration, script and source rules, before anything is built, so a
// script that would deploy is refused before it runs). It then writes the
// Worker's bundle with `wrangler deploy --dry-run --outdir .wrangler/bundle`
// (which uploads nothing), and the same bundle with the job-log diagnostic
// switched on (`npm run bundle:diagnostic`, .wrangler/bundle-diagnostic, also a dry run), and
// runs this again on them and the hosted web build (web/dist-worker,
// `npm run assets`). It exits 1 unless:
//  - the Worker bundle holds none of the tests' code (the GitHub stand-ins,
//    the test-only binding or the tests' secret) and none of the end-to-end
//    Worker's (test/e2e);
//  - the Worker bundle holds none of the job-log diagnostic (src/log-diagnostic.ts:
//    its module, job-log address, result path or User-Agent), and names its
//    entry function only behind a constant false; the diagnostic bundle, as a
//    control, holds all of them, so the search would find them;
//  - wrangler.jsonc defines AFTERGREEN_LOG_DIAGNOSTIC as exactly "false";
//    only the diagnostic script (wrangler dev) and the bundle:diagnostic dry run switch it
//    on, and no command in any script deploys or uploads without --dry-run;
//  - no bundle (the diagnostic control included) holds a credential, by its whole
//    shape;
//  - the web build holds none of the server's GitHub sign-in code;
//  - if worker/.dev.vars exists, none of its values (8 characters or more)
//    is in any bundle; the values are never printed;
//  - wrangler.jsonc names no secret in `vars`, sends no metrics and no
//    dependency list, keeps Workers Logs and Issues off, has no preview
//    URLs, and runs the Worker first only for /api/*;
//  - `npm run dev` and `npm run diagnostic` keep no local request traces, serve no
//    local explorer, read secrets only from .dev.vars, and pin Wrangler's
//    log level, so that an inherited WRANGLER_LOG=debug cannot print what
//    the runtime reports;
//  - worker/src writes nothing to the console; only github.ts, actions.ts
//    and log-diagnostic.ts call the global fetch, once each; only index.ts
//    imports the diagnostic; nothing in src imports from test/;
//  - the web build has its _headers file, its policy, and files within the
//    Free plan's static asset limits (20,000 files, 25 MiB each).
// A finding names the file and the rule; it never prints what it found.
import { gzipSync } from "node:zlib";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("..", import.meta.url));
const web = join(worker, "..", "web", "dist-worker");
const bundlePath = join(worker, ".wrangler", "bundle", "index.js");
const diagnosticBundlePath = join(worker, ".wrangler", "bundle-diagnostic", "index.js");
const configOnly = process.argv.includes("--config-only");
const problems = [];

// Credentials by their whole shape (as web/scripts/check-pages.mjs).
const SHAPES = [
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}/],
  ["a GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a JSON web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./],
];

// wrangler.jsonc, read as JSON with comments.
function stripComments(source) {
  let out = "";
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += source[++i];
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
    } else out += ch;
  }
  return out;
}

// Each command of an npm script, split at &&, ||, ; and |, as its words.
function commands(script) {
  return script
    .split(/&&|\|\||;|\|/)
    .map((c) => c.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0);
}
// The Wrangler subcommand of one command, if it runs Wrangler.
function wranglerSubcommand(words) {
  const at = words.findIndex((w) => w === "wrangler" || w.endsWith("/wrangler"));
  return at >= 0 ? (words[at + 1] ?? "") : null;
}

// The rules that need no build: wrangler.jsonc, package.json and worker/src.
function checkConfig() {
  const config = JSON.parse(stripComments(readFileSync(join(worker, "wrangler.jsonc"), "utf8")));
  for (const name of Object.keys(config.vars ?? {})) if (/secret|token|password|private|key/i.test(name)) problems.push(`wrangler.jsonc: vars.${name} looks like a secret`);
  for (const [what, re] of SHAPES) if (re.test(JSON.stringify(config))) problems.push(`wrangler.jsonc: ${what}`);
  if (config.send_metrics !== false) problems.push("wrangler.jsonc: send_metrics is not false");
  if (config.dependencies_instrumentation?.enabled !== false) problems.push("wrangler.jsonc: dependencies_instrumentation is not off");
  if (config.observability?.enabled !== false || config.observability?.redact_query_string !== true) problems.push("wrangler.jsonc: Workers Logs are not off with query strings redacted");
  if (config.observability?.issues?.enabled !== false) problems.push("wrangler.jsonc: observability Issues are not off");
  if (config.preview_urls !== false) problems.push("wrangler.jsonc: preview_urls is not false");
  if (JSON.stringify(config.assets?.run_worker_first) !== JSON.stringify(["/api/*"])) problems.push("wrangler.jsonc: run_worker_first is not exactly /api/*");
  if (JSON.stringify(config.define) !== JSON.stringify({ AFTERGREEN_LOG_DIAGNOSTIC: "false" })) problems.push('wrangler.jsonc: define is not exactly AFTERGREEN_LOG_DIAGNOSTIC "false"');
  for (const where of ["env", "vars"]) if (config[where] && JSON.stringify(config[where]).includes("AFTERGREEN_LOG_DIAGNOSTIC")) problems.push(`wrangler.jsonc: ${where} mentions the diagnostic`);

  // `npm run dev` and `npm run diagnostic`: Wrangler 4.169.1's local trace capture
  // records each request's full address (the sign-in callback's included)
  // and its local explorer serves the local D1 over HTTP, both on by
  // default; .env files and the shell's environment would be a second
  // source of secrets; and WRANGLER_LOG=debug, if the shell has it, prints
  // what the runtime reports to an attached debugger. Both scripts turn
  // these off and pin the log level to "log", Wrangler's default.
  // X_LOCAL_EXPLORER and X_LOCAL_OBSERVABILITY are read by the pinned
  // Wrangler's source but are not in Cloudflare's docs.
  const scripts = JSON.parse(readFileSync(join(worker, "package.json"), "utf8")).scripts ?? {};
  const DEV_SETTINGS = ["WRANGLER_SEND_METRICS=false", "WRANGLER_LOG=log", "X_LOCAL_EXPLORER=false", "X_LOCAL_OBSERVABILITY=false", "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false"];
  for (const name of ["dev", "diagnostic"]) {
    const devCommands = commands(scripts[name] ?? "").filter((words) => wranglerSubcommand(words) === "dev");
    if (devCommands.length !== 1) problems.push(`package.json: the ${name} script is not one wrangler dev`);
    for (const words of devCommands) for (const setting of DEV_SETTINGS) if (!words.includes(setting)) problems.push(`package.json: the ${name} script does not set ${setting}`);
  }
  for (const [name, script] of Object.entries(scripts)) {
    for (const words of commands(script)) {
      const sub = wranglerSubcommand(words);
      if ((sub === "deploy" || sub === "versions" || sub === "publish") && !words.includes("--dry-run")) problems.push(`package.json: the ${name} script deploys or uploads`);
      if (words.some((w) => w.includes("AFTERGREEN_LOG_DIAGNOSTIC"))) {
        const allowed = (name === "diagnostic" && sub === "dev") || (name === "bundle:diagnostic" && sub === "deploy" && words.includes("--dry-run"));
        if (!allowed) problems.push(`package.json: the ${name} script switches the diagnostic on`);
      }
    }
  }
  const first = commands(scripts["check:bundles"] ?? "")[0] ?? [];
  if (first.join(" ") !== "node scripts/check-bundles.mjs --config-only") problems.push("package.json: check:bundles does not check the scripts before it builds");

  // The Worker's own source.
  const src = join(worker, "src");
  for (const name of readdirSync(src)) {
    const text = readFileSync(join(src, name), "utf8");
    if (/\bconsole\s*(\.|\?\.|\[)/.test(text)) problems.push(`src/${name}: a console call`);
    // A call of the global fetch, bare or through globalThis or self; not a
    // method such as app.fetch(.
    const fetches = text.match(/(?:^|[^.\w$])fetch\s*\(|\b(?:globalThis|self)\s*\.\s*fetch\s*\(/gm) ?? [];
    if (fetches.length && !(["github.ts", "actions.ts", "log-diagnostic.ts"].includes(name) && fetches.length === 1)) problems.push(`src/${name}: a fetch`);
    if (name !== "index.ts" && name !== "log-diagnostic.ts" && /log-diagnostic/.test(text)) problems.push(`src/${name}: imports the diagnostic`);
    if (/from\s+["']\.\.\/test\//.test(text)) problems.push(`src/${name}: imports from test/`);
  }
}

function report(summary) {
  if (problems.length) {
    console.log(`check-bundles: ${problems.length} ${problems.length === 1 ? "problem" : "problems"}`);
    for (const p of problems) console.log(`  - ${p}`);
    process.exit(1);
  }
  console.log(summary);
}

checkConfig();
if (configOnly) {
  report("check-bundles: the configuration, scripts and source pass every rule (no bundle read)");
  process.exit(0);
}

if (!existsSync(bundlePath)) {
  console.error("check-bundles: no Worker bundle; run npm run bundle first");
  process.exit(2);
}
if (!existsSync(diagnosticBundlePath)) {
  console.error("check-bundles: no diagnostic control bundle; run npm run bundle:diagnostic first");
  process.exit(2);
}
if (!existsSync(join(web, "index.html"))) {
  console.error("check-bundles: no hosted web build; run npm run assets first");
  process.exit(2);
}

function walk(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        problems.push(`${relative(web, p)}: a symbolic link`);
        return [];
      }
      return st.isDirectory() ? walk(p) : [p];
    });
}
const webFiles = walk(web);
const bundle = readFileSync(bundlePath);
const diagnosticBundle = readFileSync(diagnosticBundlePath);
const webTexts = webFiles.map((p) => ({ name: `web/dist-worker/${relative(web, p)}`, bytes: readFileSync(p) }));
const texts = [{ name: "the Worker bundle", bytes: bundle }, { name: "the diagnostic control bundle", bytes: diagnosticBundle }, ...webTexts];

for (const t of texts) {
  const s = t.bytes.toString("latin1");
  for (const [what, re] of SHAPES) if (re.test(s)) problems.push(`${t.name}: ${what}`);
}

const bundleText = bundle.toString("utf8");
for (const [what, s] of [
  ["the GitHub stand-in", "MockGitHub"],
  ["the GitHub stand-in's address", "mock-github.invalid"],
  ["the network stand-in", "FakeGitHub"],
  ["the network stand-in's made-up run", "example-org"],
  ["the end-to-end Worker", "test/e2e"],
  ["the test-only binding", "TEST_MIGRATIONS"],
  ["the tests' secret", "test-secret-"],
  ["the test runtime", "cloudflare:test"],
]) {
  if (bundleText.includes(s)) problems.push(`the Worker bundle: ${what}`);
}

// The job-log diagnostic: what identifies it, read from its own source so that
// this check follows the job it names.
const diagnosticSource = readFileSync(join(worker, "src", "log-diagnostic.ts"), "utf8");
const diagnosticMarkers = [["the diagnostic's module", "// src/log-diagnostic.ts"]];
for (const [what, name] of [["the job-log address", "DIAGNOSTIC_LOGS_URL"], ["the result path", "DIAGNOSTIC_RESULT_PATH"], ["the diagnostic's User-Agent", "DIAGNOSTIC_USER_AGENT"]]) {
  const m = new RegExp(`export const ${name} = "([^"]+)";`).exec(diagnosticSource);
  if (m) diagnosticMarkers.push([what, m[1]]);
  else problems.push(`src/log-diagnostic.ts: no ${name} string to look for`);
}
const diagnosticText = diagnosticBundle.toString("utf8");
for (const [what, s] of diagnosticMarkers) {
  if (bundleText.includes(s)) problems.push(`the Worker bundle: ${what}`);
  if (!diagnosticText.includes(s)) problems.push(`the diagnostic control bundle: no ${what}, so this search proves nothing`);
  for (const t of webTexts) if (t.bytes.includes(Buffer.from(s, "utf8"))) problems.push(`${t.name}: ${what}`);
}
// The diagnostic's job by its number, wherever a job-log path is built: the app's
// own reads (src/actions.ts) build them from a saved run, never this one.
if (bundleText.includes(String(/jobId: ([0-9]+)/.exec(diagnosticSource)?.[1] ?? "no diagnostic job"))) problems.push("the Worker bundle: the diagnostic job's ID");
if (!diagnosticText.includes(String(/jobId: ([0-9]+)/.exec(diagnosticSource)?.[1] ?? "no diagnostic job"))) problems.push("the diagnostic control bundle: no diagnostic job ID, so this search proves nothing");
// The app's reads are in the Worker bundle: the log redirect's host rules
// with them.
for (const [what, s] of [["the reads module", "// src/actions.ts"], ["the log redirect policy", "// src/log-policy.ts"], ["the read routes", "// src/reads.ts"]]) {
  if (!bundleText.includes(s)) problems.push(`the Worker bundle: no ${what}`);
}
// esbuild without minification keeps the folded condition but drops the
// module: the entry function may be named only where it cannot run.
const named = bundleText.split("logDiagnosticWorker").length - 1;
const deadOnly = bundleText.split("false ? logDiagnosticWorker(").length - 1;
if (named !== deadOnly) problems.push("the Worker bundle: the diagnostic's entry function outside a constant false branch");
if (!diagnosticText.includes("true ? logDiagnosticWorker(")) problems.push("the diagnostic control bundle: the diagnostic is not switched on");

// The server's sign-in code stays on the server.
for (const t of webTexts) {
  const s = t.bytes.toString("latin1");
  for (const [what, needle] of [
    ["the client secret's name", "client_secret"],
    ["the client secret's binding", "GITHUB_CLIENT_SECRET"],
    ["GitHub's token endpoint", "login/oauth/access_token"],
    ["the GitHub API version header", "X-GitHub-Api-Version"],
  ]) {
    if (s.includes(needle)) problems.push(`${t.name}: ${what}`);
  }
}

// Local secrets, if any: checked, never printed.
const devVars = join(worker, ".dev.vars");
let localValues = 0;
if (existsSync(devVars)) {
  for (const line of readFileSync(devVars, "utf8").split(/\r?\n/)) {
    const m = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[1].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    if (value.length < 8) continue;
    localValues++;
    for (const t of texts) if (t.bytes.includes(Buffer.from(value, "utf8"))) problems.push(`${t.name}: a value from .dev.vars`);
  }
}

// The hosted web build.
const index = readFileSync(join(web, "index.html"), "utf8");
const metas = index.match(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/gi) ?? [];
if (metas.length !== 1) problems.push(`web/dist-worker/index.html: ${metas.length} Content-Security-Policy elements, not 1`);
if (!/<script type="module" crossorigin src="\/assets\/index-[A-Za-z0-9_-]{8}\.js"><\/script>/.test(index)) problems.push("web/dist-worker/index.html: not the expected entry script");
if (!existsSync(join(web, "_headers"))) problems.push("web/dist-worker/_headers: missing");
else if (!readFileSync(join(web, "_headers"), "utf8").includes("frame-ancestors 'none'")) problems.push("web/dist-worker/_headers: no frame-ancestors");
if (webFiles.length > 20000) problems.push(`web/dist-worker: ${webFiles.length} files, over the Free plan's 20,000`);
for (const p of webFiles) if (lstatSync(p).size > 25 * 1024 * 1024) problems.push(`web/dist-worker/${relative(web, p)}: over 25 MiB`);

const largest = webFiles.map((p) => [relative(web, p), lstatSync(p).size]).sort((a, b) => b[1] - a[1])[0];
console.log(`Worker bundle: ${bundle.length} bytes (${gzipSync(bundle).length} gzip; the limit is 64 MiB uncompressed)`);
console.log(`Diagnostic control bundle (not uploaded): ${diagnosticBundle.length} bytes; ${diagnosticMarkers.length} diagnostic markers looked for`);
console.log(`web/dist-worker: ${webFiles.length} files, ${webFiles.reduce((n, p) => n + lstatSync(p).size, 0)} bytes; largest ${largest[0]}, ${largest[1]} bytes (limit 25 MiB each)`);
console.log(`rules: ${SHAPES.length} credential shapes, ${localValues} local secret values${existsSync(devVars) ? "" : " (no .dev.vars)"}`);
report("check-bundles: every bundle passes every rule");
