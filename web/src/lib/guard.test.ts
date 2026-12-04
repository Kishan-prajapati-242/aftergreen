import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A static guard over the prototype's source: no browser storage, no
// network but the retriever's own WebAssembly file, no way to render text as
// HTML, no console output, and no evaluator files or live evidence. Live
// evidence is caught by its shape, a path into imports/live or the long
// numbers and hex digests that run IDs, job IDs and hashes have, so this file
// names no live identifier. Tests, the generated demo views and the synthetic
// example's input files, whose synthetic digests Go builds and checks, are not
// scanned.
const root = fileURLToPath(new URL("..", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "views" ? [] : files(p);
    return /\.(ts|svelte|js|css|html)$/.test(name) && !name.endsWith(".test.ts") ? [p] : [];
  });
}

const forbidden: [string, RegExp][] = [
  ["browser storage", /localStorage|sessionStorage|indexedDB|document\.cookie|cookieStore|caches\.|navigator\.storage|window\.name/],
  // WebRTC is listed because connect-src does not govern it.
  ["network", /XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.connection|new Image\b|window\.open|BroadcastChannel|serviceWorker|SharedWorker|new Worker|postMessage|importScripts|RTCPeerConnection/],
  ["navigation that could carry content", /location\.(href|assign|replace|search|pathname|host|hostname|port|protocol)|location\s*=|document\.domain|navigation\.navigate/],
  ["the page's title", /document\.title/],
  ["HTML rendering", /\{@html|innerHTML|outerHTML|insertAdjacentHTML|document\.write/],
  ["code from strings", /\beval\s*\(|new Function\b/],
  ["console output", /\bconsole\s*(\.|\?\.|\[)/],
  ["history with content", /history\.(push|replace)State/],
  ["evaluator files", /queries\.json|matches\.json|report\.json|eval\/retrieval/],
  ["live evidence", /imports\/live|\d{9,}|\b[0-9a-f]{12,}\b/i],
];

test("the source holds no forbidden pattern", () => {
  const all = [...files(root), join(root, "..", "index.html")];
  assert.ok(all.length > 5);
  for (const f of all) {
    const text = readFileSync(f, "utf8");
    for (const [what, re] of forbidden) {
      assert.ok(!re.test(text), `${f}: ${what}`);
    }
  }
});

// The address changes in one place, App.svelte's navigate, whose callers
// pass fixed routes.
test("only the router sets the address, and only to a route", () => {
  for (const f of [...files(root), join(root, "..", "index.html")]) {
    const sets = readFileSync(f, "utf8").match(/location\.hash\s*=(?!=)[^;\n]*/g) ?? [];
    assert.deepEqual(sets, f === join(root, "App.svelte") ? ["location.hash = hash"] : [], f);
  }
});

// The one fetch, of the page's own WebAssembly file, and the only use of
// WebAssembly, are in the retriever's loader.
test("only the retriever's loader fetches, and only its own WebAssembly file", () => {
  const loader = join(root, "lib", "retriever.ts");
  for (const f of [...files(root), join(root, "..", "index.html")]) {
    const text = readFileSync(f, "utf8");
    if (f === loader) {
      assert.deepEqual(text.match(/\bfetch\s*\([^)]*\)/g), ["fetch(wasmUrl)"], `${f}: one fetch, of wasmUrl`);
      assert.match(text, /^import wasmUrl from "\.\.\/\.\.\/wasm\/retrieve\.wasm\?url";$/m);
    } else {
      assert.ok(!/\bfetch\s*\(/.test(text), `${f}: fetch outside the loader`);
      assert.ok(!/\bWebAssembly\./.test(text), `${f}: WebAssembly outside the loader`);
    }
  }
});

// vite.config.ts exports a function of how Vite runs: these are the objects
// Vite 8 passes for a build, a preview and the dev server.
type Run = { command: "build" | "serve"; mode: string; isSsrBuild?: boolean; isPreview?: boolean };
const RUNS: Record<string, Run> = {
  build: { command: "build", mode: "production", isSsrBuild: false, isPreview: false },
  preview: { command: "serve", mode: "production", isSsrBuild: false, isPreview: true },
  dev: { command: "serve", mode: "development", isSsrBuild: false, isPreview: false },
  // Some tools leave isPreview out.
  devWithoutPreviewFlag: { command: "serve", mode: "development" },
};
async function configFor(run: Run): Promise<{ base?: string; plugins: unknown[] }> {
  const fn = (await import(join(root, "..", "vite.config.ts"))).default as (r: Run) => { base?: string; plugins: unknown[] } | Promise<{ base?: string; plugins: unknown[] }>;
  assert.equal(typeof fn, "function");
  return await fn(run);
}

// The build and its preview are served from the project site's path,
// /aftergreen/; the dev server stays at the root.
test("the build and its preview use the base /aftergreen/, and the dev server /", async () => {
  assert.equal((await configFor(RUNS.build)).base, "/aftergreen/");
  assert.equal((await configFor(RUNS.preview)).base, "/aftergreen/");
  assert.equal((await configFor(RUNS.dev)).base, "/");
  assert.equal((await configFor(RUNS.devWithoutPreviewFlag)).base, "/");
});

// The policy the build writes into the page, exactly: the page's own origin
// only, and WebAssembly may be compiled. The build's own plugin is run on
// index.html, so a policy that is not written in fails too.
test("the built page's Content-Security-Policy allows only the page's own origin and WebAssembly compilation", async () => {
  const config = await configFor(RUNS.build);
  const plugin = config.plugins.flat(Infinity).find((p) => (p as { name?: string })?.name === "aftergreen-content-security-policy") as { transformIndexHtml: (h: string) => string };
  const html = plugin.transformIndexHtml(readFileSync(join(root, "..", "index.html"), "utf8"));
  const metas = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)" \/>/g) ?? [];
  assert.equal(metas.length, 1);
  const policy = (/content="([^"]*)"/.exec(metas[0])?.[1] ?? "").split("; ");
  assert.deepEqual(policy, [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ]);
});

// Some browsers send typed text to a server to check its spelling, keep
// form fields in saved page state (Chrome writes a chosen file's path to its
// session files), or send a page's text to translate it.
test("the question box and the file pickers keep nothing, and private text is not translated", () => {
  const ask = readFileSync(join(root, "components", "Ask.svelte"), "utf8");
  const app = readFileSync(join(root, "App.svelte"), "utf8");
  const workspace = readFileSync(join(root, "components", "Workspace.svelte"), "utf8");
  // The question box's own tag, from its <input to its />: the match cannot
  // run on from another input, whose attributes would then count.
  const input = ask.match(/<input\b(?:(?!<input\b)[\s\S])*?id="ask-q"(?:(?!<input\b)[\s\S])*?\/>/)?.[0] ?? "";
  assert.match(input, /^<input\b[^]*\/>$/);
  assert.match(input, /spellcheck="false"/);
  assert.match(input, /autocomplete="off"/);
  assert.match(ask, /<form[^>]*autocomplete="off"/);
  const pickers = [...ask.matchAll(/<input[^>]*?type="file"[\s\S]*?\/>/g), ...app.matchAll(/<input[^>]*?type="file"[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.equal(pickers.length, 2);
  for (const p of pickers) assert.match(p, /autocomplete="off"/);
  // Each picker forgets its file as soon as it is taken.
  assert.match(ask, /const file = p\?\.files\?\.\[0\];\s*\/\/[^\n]*\n(\s*\/\/[^\n]*\n)*\s*if \(p\) p\.value = "";/);
  assert.match(app, /const file = picker\.files\?\.\[0\];\s*picker\.value = "";/);
  assert.match(ask, /<div class="ask" translate="no">/);
  assert.match(workspace, /translate=\{kind === "demo" \? undefined : "no"\}/);
});

// Go's own loader for the module (web/wasm/wasm_exec.js, which
// scripts/build-wasm.mjs copies from the Go installation): byte for byte
// Go's, with no network API, and only the console calls retriever.ts silences
// (writeSync, exit) or that print fixed text or a number.
test("the Go loader is Go's own, with no network API and known console calls only", () => {
  const loader = readFileSync(join(root, "..", "wasm", "wasm_exec.js"), "utf8");
  const goroot = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8", env: { ...process.env, GOTOOLCHAIN: "local" } }).trim();
  assert.equal(loader, readFileSync(join(goroot, "lib", "wasm", "wasm_exec.js"), "utf8"));
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|\bimport\s*\(|localStorage|sessionStorage|indexedDB|document\./.test(loader));
  assert.deepEqual(loader.match(/console\.\w+\([^)]*\)/g), [
    "console.log(outputBuf.substring(0, nl)",
    'console.warn("exit code:", code)',
    'console.warn("scheduleTimeoutEvent: missed timeout event")',
    "console.log(value)",
  ]);
  const retriever = readFileSync(join(root, "lib", "retriever.ts"), "utf8");
  assert.match(retriever, /g\.fs\.writeSync = \(_fd, buf\) => buf\.length;/);
  assert.match(retriever, /go\.exit = \(\) => \{\};/);
});
