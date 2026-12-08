import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A static guard over the prototype's source: no browser storage, no
// network but the retriever's own WebAssembly file and, in the hosted build
// only, the bundle producer's own WebAssembly file and this origin's /api, no
// thread but the producer's, no way to render text as HTML, no console
// output, and no evaluator files or live evidence. Live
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

// The hosted shell sets the page's title, from fixed text only (below).
const hostedShell = join(root, "components", "hosted", "HostedApp.svelte");
// The hosted build's one thread, the bundle producer's: its starter creates
// it, from this build's own file, and sends it one message; the thread
// answers with one. Each of these is allowed once, exactly as written here,
// and nothing else of the network rule is.
const producer = join(root, "lib", "producer.ts");
const producerThread = join(root, "lib", "producer.worker.ts");
const allowedNetwork = new Map([
  [producer, ['new Worker(new URL("./producer.worker.ts", import.meta.url), { type: "module" })', "worker.postMessage(request)"]],
  [producerThread, ["postMessage(message: ProducerReply): void", "scope.postMessage(reply)"]],
]);

test("the source holds no forbidden pattern", () => {
  const all = [...files(root), join(root, "..", "index.html")];
  assert.ok(all.length > 5);
  for (const f of all) {
    let text = readFileSync(f, "utf8");
    for (const allowed of allowedNetwork.get(f) ?? []) {
      assert.equal(text.split(allowed).length - 1, 1, `${f}: ${allowed} not exactly once`);
      text = text.replace(allowed, "");
    }
    for (const [what, re] of forbidden) {
      if (what === "the page's title" && f === hostedShell) continue;
      assert.ok(!re.test(text), `${f}: ${what}`);
    }
  }
  assert.ok(all.includes(producer) && all.includes(producerThread));
});

// The hosted shell names each kind of page in the title, and nothing that a
// page shows: no investigation title, run, job or log, which would go into
// the browser's history. Its one assignment takes a fixed string.
test("the hosted shell's titles are fixed text", () => {
  const text = readFileSync(hostedShell, "utf8");
  const sets = text.match(/document\.title\s*=.*$/gm) ?? [];
  assert.deepEqual(sets, ['document.title = route.page === "account" && account.me?.signedIn ? "Your profile · Aftergreen" : TITLES[route.page];']);
  const table = /const TITLES: Record<HostedRoute\["page"\], string> = \{([^}]*)\};/.exec(text)?.[1] ?? "";
  const entries = table.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
  assert.equal(entries.length, 6);
  for (const e of entries) assert.match(e, /^"?[a-z-]+"?: "[A-Za-z ]*(· )?Aftergreen",$/);
});

// The address changes in one place in each build, its shell's navigate,
// whose callers pass fixed routes: App.svelte in the GitHub Pages build, and
// HostedApp.svelte in the hosted build.
test("only the routers set the address, and only to a route", () => {
  const routers = [join(root, "App.svelte"), join(root, "components", "hosted", "HostedApp.svelte")];
  for (const f of [...files(root), join(root, "..", "index.html")]) {
    const sets = readFileSync(f, "utf8").match(/location\.hash\s*=(?!=)[^;\n]*/g) ?? [];
    assert.deepEqual(sets, routers.includes(f) ? ["location.hash = hash"] : [], f);
  }
});

// The one fetch of the page's own WebAssembly file, and the only use of
// WebAssembly, are in the retriever's loader and, in the hosted build, the
// bundle producer's thread, each of its own file. The hosted build's account
// screens have one more, in lib/account.ts: to a path that its type limits to
// this origin's /api, with cookies for the same origin only, and no redirect
// followed.
test("only the two WebAssembly loaders and the account client fetch, each only its own kind of address", () => {
  const loaders = new Map([
    [join(root, "lib", "retriever.ts"), "retrieve"],
    [producerThread, "bundle"],
  ]);
  const client = join(root, "lib", "account.ts");
  for (const f of [...files(root), join(root, "..", "index.html")]) {
    const text = readFileSync(f, "utf8");
    const module = loaders.get(f);
    if (module) {
      assert.deepEqual(text.match(/\bfetch\s*\([^)]*\)/g), ["fetch(wasmUrl)"], `${f}: one fetch, of wasmUrl`);
      assert.deepEqual(text.match(/^import wasmUrl from .*$/gm), [`import wasmUrl from "../../wasm/${module}.wasm?url";`]);
    } else if (f === client) {
      assert.deepEqual(text.match(/\bfetch\s*\([^,)]*/g), ["fetch(path"], `${f}: one fetch, of path`);
      assert.match(text, /^export async function request<T>\(method: "GET" \| "POST" \| "PATCH" \| "DELETE", path: `\/api\/\$\{string\}`,/m);
      assert.match(text, /credentials: "same-origin",/);
      assert.match(text, /redirect: "error",/);
      assert.ok(!/\bWebAssembly\./.test(text), `${f}: WebAssembly outside the loader`);
    } else {
      assert.ok(!/\bfetch\s*\(/.test(text), `${f}: fetch outside the loaders and the account client`);
      assert.ok(!/\bWebAssembly\./.test(text), `${f}: WebAssembly outside the loaders`);
      assert.ok(!/\.wasm\b/.test(text), `${f}: names a WebAssembly file`);
    }
  }
});

// The hosted product's screens are reachable only from the hosted build's
// entry. The Pages entry, main.ts, and the prototype's own files import none
// of them; the hosted entry mounts HostedApp in place of App, and is
// otherwise the same; and the hosted screens import none of the prototype's
// pages, demo data or retriever, only the modules listed here. An import is
// any of: an import statement, a dynamic import, and a file named by new
// URL(..., import.meta.url), such as a thread's script.
test("only the hosted entry includes the hosted screens, and they include none of the prototype's pages", () => {
  const imports = (f: string) => readFileSync(join(root, f), "utf8").match(/^import .*;$/gm) ?? [];
  const pages = imports("main.ts");
  const hosted = imports("main-worker.ts");
  assert.deepEqual(
    hosted.filter((l) => !pages.includes(l)),
    ['import HostedApp from "./components/hosted/HostedApp.svelte";'],
  );
  assert.deepEqual(
    pages.filter((l) => !hosted.includes(l)),
    ['import App from "./App.svelte";'],
  );
  assert.ok(!pages.some((l) => /account|hosted/i.test(l)));
  const hostedDirs = [join(root, "components", "account"), join(root, "components", "hosted")];
  const hostedOnly = [
    join(root, "lib", "account.ts"),
    join(root, "lib", "account.svelte.ts"),
    join(root, "lib", "evidence.ts"),
    join(root, "lib", "producer.ts"),
    join(root, "lib", "producer.worker.ts"),
    join(root, "main-worker.ts"),
  ];
  const isHosted = (f: string) => hostedDirs.some((d) => f.startsWith(d + "/")) || hostedOnly.includes(f);
  const shared = new Set([
    "svelte",
    "app.css",
    "components/ThemeToggle.svelte",
    "lib/announce.svelte.ts",
    "lib/digest.ts",
    "lib/format.ts",
    "lib/logtext.ts",
    "lib/motion.svelte.ts",
    "lib/theme.svelte.ts",
    "../../contracts/ts/account-api-v0.ts",
    "../wasm/wasm_exec.js",
  ]);
  // The hosted build's own imports from outside src: the bundle contract's
  // validator and the producer's WebAssembly file.
  const hostedExternal = new Set(["../../contracts/ts/bundle-v2.ts", "../wasm/bundle.wasm?url"]);
  let checked = 0;
  for (const f of files(root)) {
    const specs = [...readFileSync(f, "utf8").matchAll(/from "([^"]+)"|^import "([^"]+)";$|\bimport\(\s*"([^"]+)"\s*\)|new URL\(\s*"([^"]+)",\s*import\.meta\.url\s*\)/gm)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
    const targets = specs.map((spec) => [spec, spec.startsWith(".") ? relative(root, resolve(dirname(f), spec)) : spec]);
    if (!isHosted(f)) {
      for (const [spec, target] of targets) {
        assert.ok(!/account|hosted/.test(spec), `${f}: imports ${spec}`);
        assert.ok(!isHosted(join(root, target)) && !hostedExternal.has(target), `${f}: imports ${spec}`);
      }
      continue;
    }
    for (const [spec, target] of targets) {
      const ok = shared.has(target) || hostedExternal.has(target) || isHosted(join(root, target)) || target.startsWith("@fontsource");
      assert.ok(ok, `${f}: imports ${spec}`);
      checked++;
    }
  }
  assert.ok(checked > 20);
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
  // npm run build:worker: the hosted build.
  hosted: { command: "build", mode: "worker", isSsrBuild: false, isPreview: false },
};
type Config = { base?: string; plugins: unknown[]; build?: { outDir?: string } };
async function configFor(run: Run): Promise<Config> {
  const fn = (await import(join(root, "..", "vite.config.ts"))).default as (r: Run) => Config | Promise<Config>;
  assert.equal(typeof fn, "function");
  return await fn(run);
}
const pluginNames = (c: Config) => c.plugins.flat(Infinity).map((p) => (p as { name?: string })?.name);

// The build and its preview are served from the project site's path,
// /aftergreen/; the dev server stays at the root.
test("the build and its preview use the base /aftergreen/, and the dev server /", async () => {
  assert.equal((await configFor(RUNS.build)).base, "/aftergreen/");
  assert.equal((await configFor(RUNS.preview)).base, "/aftergreen/");
  assert.equal((await configFor(RUNS.dev)).base, "/");
  assert.equal((await configFor(RUNS.devWithoutPreviewFlag)).base, "/");
  // The Pages build has neither of the hosted build's plugins, and writes to
  // dist.
  const pages = await configFor(RUNS.build);
  assert.equal(pages.build?.outDir, "dist");
  assert.deepEqual(pluginNames(pages).filter((n) => n?.startsWith("aftergreen-")), ["aftergreen-content-security-policy"]);
});

// The hosted build: base /, its own folder, the hosted entry with its own
// title and description, and a _headers file with the page's policy as a
// header plus no framing. Its policy is the Pages build's: it compiles the
// bundle producer's WebAssembly, in the producer's thread, whose script the
// _headers file covers too.
test("the hosted build uses the base /, writes dist-worker, swaps in main-worker.ts and its own title, and adds the headers file", async () => {
  const config = await configFor(RUNS.hosted);
  assert.equal(config.base, "/");
  assert.equal(config.build?.outDir, "dist-worker");
  assert.deepEqual(pluginNames(config).filter((n) => n?.startsWith("aftergreen-")), ["aftergreen-content-security-policy", "aftergreen-hosted-entry", "aftergreen-hosted-headers"]);
  const entry = config.plugins.flat(Infinity).find((p) => (p as { name?: string })?.name === "aftergreen-hosted-entry") as { transformIndexHtml: { order: string; handler: (h: string) => string } };
  assert.equal(entry.transformIndexHtml.order, "pre");
  const html = entry.transformIndexHtml.handler(readFileSync(join(root, "..", "index.html"), "utf8"));
  assert.match(html, /<script type="module" src="\/src\/main-worker\.ts"><\/script>/);
  assert.ok(!html.includes("/src/main.ts"));
  // Not the prototype's: no tab, history entry or search result says
  // "prototype", or promises a baseline the hosted product does not build.
  assert.match(html, /<title>Aftergreen<\/title>/);
  const description = /<meta name="description" content="([^"]*)" \/>/.exec(html)?.[1] ?? "";
  assert.ok(description.startsWith("Aftergreen: save a failed GitHub Actions run"), description);
  assert.ok(!/prototype|baseline|cited|evidence/i.test(`${description} ${/<title>([^<]*)<\/title>/.exec(html)?.[1]}`));
  assert.throws(() => entry.transformIndexHtml.handler("<html></html>"));
  const csp = config.plugins.flat(Infinity).find((p) => (p as { name?: string })?.name === "aftergreen-content-security-policy") as { transformIndexHtml: (h: string) => string };
  const hostedMeta = /<meta http-equiv="Content-Security-Policy" content="([^"]*)" \/>/.exec(csp.transformIndexHtml(html))?.[1];
  assert.equal(hostedMeta, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'");
  const { hostedHeaders } = (await import(join(root, "..", "vite.config.ts"))) as { hostedHeaders: string };
  assert.equal(
    hostedHeaders,
    [
      "/*",
      "  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "  X-Content-Type-Options: nosniff",
      "  Referrer-Policy: no-referrer",
      "  X-Frame-Options: DENY",
      "  Cross-Origin-Opener-Policy: same-origin",
      "",
    ].join("\n"),
  );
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
  // The hosted screens' fields and forms, and the screens themselves,
  // likewise: every field keeps nothing, every text box is not sent for a
  // spelling check, and the account's pages and the header's account
  // controls are not translated.
  const hostedDirs = [join(root, "components", "account"), join(root, "components", "hosted")];
  const hostedText = hostedDirs.flatMap((d) => readdirSync(d).map((n) => readFileSync(join(d, n), "utf8")));
  const fields = hostedText.flatMap((t) => t.match(/<(input|textarea|select)\b(?:(?!<(input|textarea|select)\b)[\s\S])*?\/?>/g) ?? []);
  assert.equal(fields.length, 7);
  const types = fields.map((i) => /^<input\b[\s\S]*?\btype="([a-z]+)"/.exec(i)?.[1]);
  assert.deepEqual([...new Set(types)].sort(), ["checkbox", "radio", "text"]);
  for (const i of fields) {
    assert.match(i, /autocomplete="off"/);
    if (/type="text"/.test(i)) assert.match(i, /spellcheck="false"/);
  }
  const forms = hostedText.flatMap((t) => t.match(/<form\b[^>]*>/g) ?? []);
  assert.equal(forms.length, 3);
  for (const f of forms) assert.match(f, /autocomplete="off"/);
  assert.match(readFileSync(join(hostedDirs[0], "AccountPages.svelte"), "utf8"), /<div class="account-page" translate="no">/);
  assert.match(readFileSync(join(hostedDirs[1], "HostedHeader.svelte"), "utf8"), /<nav aria-label="Account" translate="no">/);
});

// Go's own loader for the modules (web/wasm/wasm_exec.js, which
// scripts/build-wasm.mjs copies from the Go installation): byte for byte
// Go's, with no network API, and only the console calls that retriever.ts
// and the producer's thread silence (writeSync, exit) or that print fixed
// text or a number.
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
  const thread = readFileSync(producerThread, "utf8");
  assert.match(thread, /scope\.fs\.writeSync = \(_fd, buf\) => buf\.length;/);
  assert.match(thread, /go\.exit = \(\) => \{\};/);
});
