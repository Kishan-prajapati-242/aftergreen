// The new-question page (src/components/Ask.svelte) in headless Chrome, on
// the production build, with the synthetic example only; no file is chosen.
//  - A question edited while its ranking loads the retriever (held back, or
//    failing) or waits to paint, or after its cards are shown, leaves none of
//    the old ranking's cards, status or refusal. A refusal of an example that
//    could not be loaded stays. The files stay chosen, and the edited
//    question can be ranked.
//  - A question that the files share only common words with (contract v1) is
//    said to, in the status region and before its cards, which stay listed
//    and are each marked; a question that shares other words gets no such
//    notice, and one that shares no word is said not to rule out an answer.
//  - Every request DevTools reports in the run is a GET of one of the page's
//    own files, with no query or body. After each width's checks there is no
//    console output, nothing in the origin's storage, and none of the
//    questions it searches for in the address, the title or the history; the
//    failure checks allow only their failed loads' network errors. Once Chrome
//    has closed itself, none of the typed questions it searches for is in its
//    profile's files, as typed, in UTF-16 or percent-encoded. (Chrome also
//    writes encrypted copies of its session and compresses some stores; the
//    search cannot see into either.)
//
//  - The build is served under /aftergreen/, as GitHub Pages serves the
//    project site (observed on the live site): a redirect from /aftergreen,
//    and nothing outside the base.
//    At each width the landing page shows through that redirect, with its
//    favicon and its three fonts from under the base; a demo route and the
//    new-question route load directly, through the redirect, and again after
//    a reload; the retriever is fetched from under the base, and ranks when
//    its file is served without the WebAssembly type too; no page response is
//    other than 200, nothing breaks the Content-Security-Policy, and nothing
//    is wider than the screen. Typing a letter of another alphabet fetches a
//    font file for it, which the host sees (web/README.md says so).
//
// npm run test:browser builds first, then serves dist on 127.0.0.1 and drives
// Chrome through its DevTools pipe, with a throwaway profile in which no host
// name but 127.0.0.1 resolves; nothing is installed. Set CHROME to Chrome's
// executable if it is not found.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist", import.meta.url));
// The production base (vite.config.ts; guard.test.ts checks the config).
const BASE = "/aftergreen/";
const CHROME =
  process.env.CHROME ||
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => existsSync(p));
const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800, mobile: false },
  { name: "phone", width: 390, height: 844, mobile: true },
];
const A = "Which npm error stopped the install?";
const B = "Which node-version does each workflow set?";
const C = "Which packages did npm fetch?";
const D = "What did npm print about the engine?";
// A word, and a question holding it, in none of the page's own files, so that
// finding either in Chrome's profile could only mean a question was kept. The
// word alone survives the percent-encoding of an address. A, C and D are in
// none of the page's files either; B, a demo question, is.
// Questions whose words case A's indexed text holds only as common words (the
// first is the one that was reported, which listed three cards matched on
// "the"), and one that it holds none of.
const GOAL = "what was the project goal?";
const COMMON = "Is this all there is?";
const NOWORD = "zebra quokka";
const WORD = "zqxsentinel7";
const SENTINEL = `Which ${WORD} error stopped the install?`;
// How a kept question could be written: as typed, or percent-encoded in an
// address; and the sentinel word alone.
const traces = (questions) => [WORD, ...questions.flatMap((q) => [q, encodeURIComponent(q)])];
const decoded = (url) => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};
// The policy vite.config.ts writes; guard.test.ts checks the config itself.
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
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// Whether a promise settles within a time; the timer is cleared either way.
const within = (p, ms) =>
  new Promise((done) => {
    const t = setTimeout(() => done(false), ms);
    p.then(
      () => (clearTimeout(t), done(true)),
      () => (clearTimeout(t), done(true)),
    );
  });

// dist, served as GitHub Pages serves a project site, as observed on the
// live site: a redirect (301) from the base without its slash, a folder's
// index.html, and nothing outside the base. Unlike GitHub, this server
// answers GET only, and with its own types and no caching.
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};
const REDIRECT = BASE.slice(0, -1);
function fileFor(pathname) {
  try {
    const path = decodeURIComponent(pathname);
    if (!path.startsWith(BASE)) return null;
    const rel = path.slice(BASE.length);
    const file = resolve(DIST, "./" + (rel === "" || rel.endsWith("/") ? `${rel}index.html` : rel));
    return file.startsWith(DIST + sep) && existsSync(file) && statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}
// What the server answered: each path, its status and its type. A test can
// serve the WebAssembly file without its type, as a host might.
const served = [];
let wasmType = TYPES[".wasm"];
function serve() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://host").pathname;
    if (req.method === "GET" && pathname === REDIRECT) {
      served.push({ path: pathname, status: 301 });
      res.writeHead(301, { location: BASE, "cache-control": "no-store" }).end();
      return;
    }
    const file = req.method === "GET" ? fileFor(pathname) : null;
    if (!file) {
      served.push({ path: pathname, status: 404 });
      res.writeHead(404).end();
      return;
    }
    const type = extname(file) === ".wasm" ? wasmType : (TYPES[extname(file)] ?? "application/octet-stream");
    served.push({ path: pathname, status: 200, type });
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" }).end(readFileSync(file));
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

// Chrome's DevTools pipe: JSON messages, each ended by a NUL byte, on file
// descriptors 3 (to Chrome) and 4 (from Chrome). Once a page is attached,
// commands go to it unless they are for Chrome itself.
class DevTools {
  constructor(input, output) {
    this.input = input;
    this.id = 0;
    this.session = undefined;
    this.waiting = new Map();
    this.listeners = new Map();
    let pending = Buffer.alloc(0);
    output.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (let end = pending.indexOf(0); end >= 0; end = pending.indexOf(0)) {
        const msg = JSON.parse(pending.subarray(0, end).toString("utf8"));
        pending = pending.subarray(end + 1);
        this.receive(msg);
      }
    });
    output.on("close", () => {
      for (const w of this.waiting.values()) w.reject(new Error(`${w.method}: Chrome closed its DevTools pipe`));
      this.waiting.clear();
    });
  }
  receive(msg) {
    const w = this.waiting.get(msg.id);
    if (w) {
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(`${w.method}: ${msg.error.message}`));
      else w.resolve(msg.result);
    } else if (msg.method) {
      for (const fn of [...(this.listeners.get(msg.method) ?? [])]) fn(msg.params);
    }
  }
  send(method, params = {}, { browser = false } = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method} timed out`));
      }, 30_000);
      const settle = (fn) => (v) => (clearTimeout(t), fn(v));
      this.waiting.set(id, { method, resolve: settle(resolve), reject: settle(reject) });
      const sessionId = browser ? undefined : this.session;
      this.input.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }
  on(method, fn) {
    const list = this.listeners.get(method) ?? [];
    this.listeners.set(method, list);
    list.push(fn);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }
  next(method, ms = 15_000) {
    return new Promise((resolve, reject) => {
      const off = this.on(method, (p) => {
        clearTimeout(t);
        off();
        resolve(p);
      });
      const t = setTimeout(() => {
        off();
        reject(new Error(`no ${method} within ${ms} ms`));
      }, ms);
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
}

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), "aftergreen-browser-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      // No host name but 127.0.0.1 resolves, so Chrome's own services cannot
      // reach their hosts by name.
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-breakpad",
      "--disable-domain-reliability",
      "--disable-client-side-phishing-detection",
      "--disable-features=MediaRouter,OptimizationHints,Translate",
      "--no-pings",
      "--use-mock-keychain",
      // Keep timers and frames running in a page that nobody looks at.
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const failed = new Promise((_, fail) => chrome.once("error", (e) => fail(new Error(`Chrome did not start: ${e.message}`))));
  failed.catch(() => {});
  const exited = new Promise((done) => {
    chrome.once("exit", done);
    chrome.once("error", done);
  });
  for (const s of [chrome.stdio[3], chrome.stdio[4]]) s.on("error", () => {});
  const remove = () => {
    process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
    rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  };
  // Let Chrome close itself, writing its profile as it would for a person;
  // then insist. Says whether Chrome closed itself.
  let closedItself = false;
  const close = async () => {
    if (chrome.pid === undefined || chrome.exitCode !== null || chrome.signalCode !== null) return closedItself;
    devtools.send("Browser.close", {}, { browser: true }).catch(() => {});
    closedItself = await within(exited, 5000);
    if (!closedItself) {
      chrome.kill("SIGKILL");
      await within(exited, 5000);
    }
    return closedItself;
  };
  const interrupted = (signal) => {
    chrome.kill("SIGKILL");
    remove();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", interrupted).once("SIGTERM", interrupted);
  const devtools = new DevTools(chrome.stdio[3], chrome.stdio[4]);
  try {
    const { targetInfos } = await Promise.race([devtools.send("Target.getTargets", {}, { browser: true }), failed]);
    const targetId = targetInfos.find((t) => t.type === "page")?.targetId ?? (await devtools.send("Target.createTarget", { url: "about:blank" }, { browser: true })).targetId;
    devtools.session = (await devtools.send("Target.attachToTarget", { targetId, flatten: true }, { browser: true })).sessionId;
  } catch (e) {
    await close();
    remove();
    throw e;
  }
  return { page: devtools, profile, close, remove };
}

// Every regular file under a folder that holds one of the texts, in UTF-8 or
// UTF-16LE (in which Chrome keeps a page's form state).
function holding(dir, texts) {
  const needles = texts.flatMap((t) => [Buffer.from(t, "utf8"), Buffer.from(t, "utf16le")]);
  const found = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && needles.some((n) => readFileSync(p).includes(n))) found.push(p.slice(dir.length));
    }
  };
  walk(dir);
  return found;
}

let server, browser, page, base;
const requests = [];
const responses = [];
const violations = [];
const consoleOut = [];
const errors = [];

before(async () => {
  assert.ok(CHROME && existsSync(CHROME), "Chrome was not found: set CHROME to its executable");
  assert.ok(existsSync(join(DIST, "index.html")), "no production build: run npm run build");
  server = await serve();
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launch();
  page = browser.page;
  page.on("Network.requestWillBeSent", (p) => requests.push({ url: p.request.url, method: p.request.method, body: !!p.request.hasPostData }));
  page.on("Network.responseReceived", (p) => responses.push({ url: p.response.url, status: p.response.status, type: p.response.mimeType }));
  page.on("Runtime.consoleAPICalled", (p) => consoleOut.push(p.type));
  page.on("Log.entryAdded", (p) => consoleOut.push(`${p.entry.source} ${p.entry.level}`));
  page.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
  page.on("Runtime.bindingCalled", (p) => p.name === "__aftergreenViolation" && violations.push(p.payload));
  for (const domain of ["Page", "Runtime", "Network", "Log"]) await page.send(`${domain}.enable`);
  // Every document reports what its Content-Security-Policy blocked.
  await page.send("Runtime.addBinding", { name: "__aftergreenViolation" });
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `document.addEventListener("securitypolicyviolation", (e) => globalThis.__aftergreenViolation(e.violatedDirective + " " + e.blockedURI));`,
  });
  // Every load of the WebAssembly file goes to the server, where it can be held.
  await page.send("Network.setCacheDisabled", { cacheDisabled: true });
});

after(async () => {
  try {
    await browser?.close();
    browser?.remove();
  } finally {
    server?.closeAllConnections();
    server?.close();
  }
});

async function waitFor(expression, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if (await page.eval(expression)) return;
    } catch {
      // The document is being replaced.
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

// A fresh document at the address, so that the retriever is not loaded yet.
async function navigate(hash) {
  await page.send("Page.navigate", { url: "about:blank" });
  await waitFor(`location.href === "about:blank"`, "a blank page");
  await page.send("Page.navigate", { url: `${base}${BASE}#${hash}` });
}
// ... on the synthetic example's first case.
async function open() {
  await navigate("ask/case-a");
  await waitFor(
    `[...document.querySelectorAll(".slots .state")].filter((e) => e.textContent.startsWith("from the synthetic example · ")).length === 3`,
    "the synthetic example in the three slots",
  );
  assert.equal(await page.eval(`typeof globalThis.aftergreenRetrieve`), "undefined", "the retriever was already loaded");
}

// Type over the whole question, as when it is selected.
async function type(text) {
  await page.eval(`(() => { const q = document.querySelector("#ask-q"); q.focus(); q.select(); })()`);
  await page.send("Input.insertText", { text });
}
async function key(key, code, keyCode, text) {
  await page.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}
const enter = () => key("Enter", "Enter", 13, "\r");

const look = () =>
  page.eval(`(() => ({
    question: document.querySelector("#ask-q").value,
    status: document.querySelector(".qform .status").textContent.trim(),
    refusal: document.querySelector(".qform .refusal")?.textContent.replace(/\\s+/g, " ").trim() ?? null,
    views: [...document.querySelectorAll("#question-text")].map((e) => e.textContent.trim()),
    cards: document.querySelectorAll(".cards article.card").length,
    rankDisabled: document.querySelector(".qform button[type=submit]").disabled,
    slots: [...document.querySelectorAll(".slots .state")].map((e) => e.textContent.trim()),
    example: document.querySelector('.examples button[aria-pressed="true"]')?.textContent.trim() ?? null,
  }))()`);
const ranked = () => waitFor(`document.querySelector(".qform .status").textContent.trim().startsWith("Ranked in ")`, "a ranking");
// Long enough for a ranking that was still waiting to show itself: several
// frames and a timer, past the page's own wait of a frame and a timer.
const settle = () =>
  page.eval(`new Promise((done) => { let n = 0; const f = () => (++n < 5 ? requestAnimationFrame(f) : setTimeout(done, 250)); requestAnimationFrame(f); })`);

// Requests as DevTools reported them: each a GET of one of the page's own
// files, under the base, with no query or body (or of the base without its
// slash, which the server redirects).
function checkRequests(made) {
  assert.ok(made.some((r) => r.url.endsWith(".wasm")), "the retriever was never fetched");
  for (const r of made) {
    if (r.url.startsWith("data:")) continue;
    const u = new URL(r.url);
    assert.equal(u.origin, base, "a request to another origin");
    assert.equal(r.method, "GET");
    assert.equal(r.body, false, "a request with a body");
    assert.equal(u.search, "", "a request with a query");
    assert.ok(u.pathname === REDIRECT || fileFor(u.pathname), "a request for something that is not one of the page's files under the base");
  }
}
// Whether anything on the page is wider than its viewport.
const overflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
// Font files the server has sent since a point in its log.
const fontsSince = (i) => served.slice(i).filter((s) => s.status === 200 && /\.woff2?$/.test(s.path)).map((s) => s.path);

// Holds the page's requests for its WebAssembly file until each is released.
async function holdWasm() {
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*.wasm", requestStage: "Request" }] });
  return {
    paused: () => page.next("Fetch.requestPaused"),
    release: (p) => page.send("Fetch.continueRequest", { requestId: p.requestId }),
    fail: (p) => page.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "Failed" }),
    stop: () => page.send("Fetch.disable"),
  };
}

for (const vp of VIEWPORTS) {
  describe(`${vp.name}, ${vp.width} px wide`, () => {
    let from = { requests: 0, responses: 0, violations: 0, console: 0, errors: 0 };
    before(async () => {
      from = { requests: requests.length, responses: responses.length, violations: violations.length, console: consoleOut.length, errors: errors.length };
      await page.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: vp.mobile ? 2 : 1, mobile: vp.mobile });
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: vp.mobile });
    });

    test("a question changed while the retriever loads: its old cards never show, and the new one can be ranked", async () => {
      await open();
      const hold = await holdWasm();
      try {
        await type(A);
        const paused = hold.paused();
        await enter();
        const request = await paused;
        const loading = await look();
        await type(B);
        const edited = await look();
        await hold.release(request);
        await waitFor(`typeof globalThis.aftergreenRetrieve === "function"`, "the retriever");
        await settle();
        const loaded = await look();
        assert.deepEqual(loaded.views, [], "a view is shown under the changed question");
        assert.equal(loaded.cards, 0);
        assert.equal(loaded.status, "", "the dropped ranking set a status");
        assert.equal(loaded.rankDisabled, false);
        assert.equal(loaded.question, B);
        // The edit dropped the waiting ranking at once: its status went, and
        // Rank was free again. The files stayed.
        assert.match(loading.status, /^Loading the retriever/);
        assert.equal(loading.rankDisabled, true);
        assert.equal(edited.status, "", "the old ranking's status stays");
        assert.equal(edited.rankDisabled, false, "Rank stays disabled");
        assert.deepEqual(loaded.slots, loading.slots);
        await enter();
        await ranked();
        const now = await look();
        assert.deepEqual(now.views, [B]);
        assert.equal(now.question, B);
      } finally {
        await hold.stop();
      }
    });

    test("a question changed and ranked again while the retriever loads: only the new question's view shows", async () => {
      await open();
      const hold = await holdWasm();
      try {
        await type(A);
        const paused = hold.paused();
        await enter();
        const request = await paused;
        await type(B);
        await enter();
        const waiting = await look();
        assert.match(waiting.status, /^Loading the retriever/);
        assert.equal(waiting.rankDisabled, true);
        // The dropped ranking wakes first when the file arrives; Rank must
        // stay disabled while the newer one waits to paint.
        await page.eval(`(() => {
          const status = document.querySelector(".qform .status"), rank = document.querySelector(".qform button[type=submit]");
          window.__rankFree = null;
          const watch = new MutationObserver(() => {
            if (!status.textContent.trim().startsWith("Ranking")) return;
            watch.disconnect();
            window.__rankFree = !rank.disabled;
          });
          watch.observe(status, { childList: true, characterData: true, subtree: true });
        })()`);
        await hold.release(request);
        await ranked();
        await settle();
        const now = await look();
        assert.deepEqual(now.views, [B], "the view is not the changed question's");
        assert.equal(now.question, B);
        assert.equal(now.rankDisabled, false);
        assert.equal(await page.eval("window.__rankFree"), false, "Rank was free while the ranking waited to paint");
      } finally {
        await hold.stop();
      }
    });

    test("a question changed while the ranking waits to paint: its old cards never show", async () => {
      await open();
      await type(A);
      await enter();
      await ranked();
      // Once the status says the ranking is next, change the question before
      // the page paints, as a keystroke landing in that frame would.
      await page.eval(`(() => {
        const status = document.querySelector(".qform .status"), q = document.querySelector("#ask-q");
        window.__edited = false;
        const watch = new MutationObserver(() => {
          if (!status.textContent.trim().startsWith("Ranking")) return;
          watch.disconnect();
          q.value = ${JSON.stringify(C)};
          q.dispatchEvent(new Event("input", { bubbles: true }));
          window.__edited = true;
        });
        watch.observe(status, { childList: true, characterData: true, subtree: true });
      })()`);
      await type(D);
      await enter();
      await waitFor(`window.__edited === true`, "the edit before the paint");
      await settle();
      const now = await look();
      assert.deepEqual(now.views, [], "a view is shown under the changed question");
      assert.equal(now.cards, 0);
      assert.equal(now.status, "");
      assert.equal(now.question, C);
      assert.equal(now.rankDisabled, false);
      await enter();
      await ranked();
      assert.deepEqual((await look()).views, [C]);
    });

    test("editing a question after its cards show clears them and the status, keeps the files, and the edit can be ranked", async () => {
      await open();
      await type(A);
      await enter();
      await ranked();
      const shown = await look();
      assert.deepEqual(shown.views, [A]);
      assert.ok(shown.cards > 0);
      // Delete the question mark.
      await page.eval(`(() => { const q = document.querySelector("#ask-q"); q.focus(); q.setSelectionRange(q.value.length, q.value.length); })()`);
      await key("Backspace", "Backspace", 8);
      const edited = await look();
      assert.equal(edited.question, A.slice(0, -1));
      assert.deepEqual(edited.views, [], "the old question's view stays");
      assert.equal(edited.cards, 0);
      assert.equal(edited.status, "");
      assert.equal(edited.refusal, null);
      assert.deepEqual(edited.slots, shown.slots);
      assert.equal(edited.example, "Case A");
      await enter();
      await ranked();
      const now = await look();
      assert.deepEqual(now.views, [A.slice(0, -1)]);
      assert.ok(now.cards > 0);
    });

    test("editing a question clears the refusal of the question it replaced", async () => {
      await open();
      await type("??");
      await enter();
      await waitFor(`!!document.querySelector(".qform .refusal")`, "a refusal");
      await type("npm error");
      const now = await look();
      assert.equal(now.refusal, null, "the old question's refusal stays");
      assert.equal(now.status, "");
      await enter();
      await ranked();
      assert.deepEqual((await look()).views, ["npm error"]);
    });

    // What the page says about matches (contract v1): before the cards, which
    // stay listed in their order, and in the status region.
    const matchesSeen = () =>
      page.eval(`(() => {
        const text = (e) => e?.textContent.replace(/\\s+/g, " ").trim() ?? null;
        const notice = document.querySelector(".cards .empty.nomatch");
        const list = document.querySelector(".cards ul.list");
        const cards = [...document.querySelectorAll(".cards article.card")];
        return {
          status: text(document.querySelector('.qform .status[role="status"]')),
          notice: text(notice),
          noticeFirst: !!notice && !!list && !!(notice.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING),
          cards: cards.length,
          flagged: cards.filter((c) => [...c.querySelectorAll(".flag")].some((f) => f.textContent.trim() === "only common words")).length,
        };
      })()`);

    test("a question that shares only common words with the files is said to, before its cards, which stay listed and marked", async () => {
      for (const [q, words, n] of [
        [GOAL, "“the”", 3],
        [COMMON, "“this”", 1],
      ]) {
        await open();
        await type(q);
        await enter();
        await ranked();
        const seen = await matchesSeen();
        assert.match(seen.status, /no passage of these files shares more than common words with this question/, q);
        assert.ok(seen.status.includes(words), `${q}: ${seen.status}`);
        assert.ok(seen.notice?.startsWith("These inputs gave no matching evidence beyond common words."), `${q}: ${seen.notice}`);
        const phrase = n === 1 ? `the listed card shares ${words}` : `the ${n} listed cards share ${words}`;
        assert.ok(seen.notice.includes(phrase) && seen.status.includes(phrase), `${q}: ${seen.notice} / ${seen.status}`);
        assert.ok(!seen.notice.includes("The only words they share"), "the notice claims to know every shared word");
        assert.match(seen.notice, /it does not mean the question has no answer/);
        assert.ok(seen.noticeFirst, "the notice comes after the cards");
        assert.equal(seen.cards, n, q);
        assert.equal(seen.flagged, n, `${q}: every card shares only common words`);
      }
    });

    test("a question that shares other words gets no such notice, and a question that shares none is said not to rule out an answer", async () => {
      await open();
      await type(A);
      await enter();
      await ranked();
      let seen = await matchesSeen();
      assert.ok(seen.cards > 0);
      assert.equal(seen.notice, null, "a notice for a question that shares other words");
      assert.doesNotMatch(seen.status, /shares more than common words with this question/);
      assert.ok(seen.flagged < seen.cards);
      await type(NOWORD);
      await enter();
      await ranked();
      seen = await matchesSeen();
      assert.equal(seen.cards, 0);
      assert.match(seen.status, /no passage shares a word with this question, so no card is listed\. That does not mean the question has no answer\./);
      assert.ok(seen.notice?.startsWith("No passage shares a word with this question, so no card is listed."), seen.notice);
      assert.match(seen.notice, /That does not mean the question has no answer/);
    });

    // Served as GitHub Pages serves the project site.
    test("through the redirect from /aftergreen, the landing page shows with its favicon and fonts from under the base, nothing outside the base is served, and nothing is wider than the screen", async () => {
      await page.send("Page.navigate", { url: "about:blank" });
      await waitFor(`location.href === "about:blank"`, "a blank page");
      const at = served.length;
      await page.send("Page.navigate", { url: `${base}${REDIRECT}` });
      await waitFor(`location.pathname === ${JSON.stringify(BASE)} && !!document.querySelector(".hero h1")`, "the landing page");
      assert.equal(await page.eval("location.href"), `${base}${BASE}`);
      assert.deepEqual(served.slice(at, at + 2).map((s) => [s.path, s.status]), [[REDIRECT, 301], [BASE, 200]]);
      // The favicon, at the address index.html gives it.
      const icon = await page.eval(`(async () => {
        const link = document.querySelector('link[rel="icon"]');
        const loaded = await new Promise((done) => { const i = new Image(); i.onload = () => done(true); i.onerror = () => done(false); i.src = link.href; });
        return { href: link.href, loaded };
      })()`);
      assert.deepEqual(icon, { href: `${base}${BASE}favicon.svg`, loaded: true });
      await page.eval(`document.fonts.ready.then(() => true)`);
      const families = await page.eval(`[...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/["']/g, ""))`);
      for (const family of ["Fraunces Variable", "IBM Plex Sans Variable", "IBM Plex Mono"]) assert.ok(families.includes(family), `${family} did not load`);
      // Every font file asked for was under the base and served, and no face
      // failed to load.
      const asked = served.slice(at).filter((s) => /\.woff2?$/.test(s.path));
      assert.ok(asked.length >= 3, "fewer font files than families");
      for (const s of asked) assert.ok(s.status === 200 && s.path.startsWith(`${BASE}assets/`), `a font file answered ${s.status}, or from outside the base`);
      assert.equal(await page.eval(`[...document.fonts].filter((f) => f.status === "error").length`), 0, "a font face failed to load");
      assert.ok((await overflow()) <= 0, "the landing page is wider than the screen");
      // Nothing outside the base, and no missing file, is served.
      for (const path of ["/", "/favicon.svg", "/assets/", `${BASE}missing`]) assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    });

    test("a demo route and the new-question route load directly, through the redirect, and again after a reload, which forgets the question", async () => {
      const demo = `location.hash === "#demo/case-b/2" && document.querySelectorAll(".cards article.card").length > 0`;
      await navigate("demo/case-b/2");
      await waitFor(demo, "the demo view");
      assert.ok((await overflow()) <= 0, "the demo view is wider than the screen");
      await page.send("Page.reload", { ignoreCache: true });
      await waitFor(demo, "the demo view after a reload");
      const example = `[...document.querySelectorAll(".slots .state")].filter((e) => e.textContent.startsWith("from the synthetic example · ")).length === 3`;
      for (const url of [`${base}${BASE}#ask/case-a`, `${base}${REDIRECT}#ask/case-a`]) {
        await page.send("Page.navigate", { url: "about:blank" });
        await waitFor(`location.href === "about:blank"`, "a blank page");
        await page.send("Page.navigate", { url });
        await waitFor(`location.href === ${JSON.stringify(`${base}${BASE}#ask/case-a`)} && ${example}`, `the new-question page from ${url}`);
      }
      await type(A);
      await enter();
      await ranked();
      assert.ok((await look()).cards > 0);
      assert.ok((await overflow()) <= 0, "the new-question page is wider than the screen");
      await page.send("Page.reload", { ignoreCache: true });
      await waitFor(`${example} && document.querySelector("#ask-q").value === ""`, "the new-question page after a reload");
      const reloaded = await look();
      assert.equal(reloaded.cards, 0);
      assert.deepEqual(reloaded.views, []);
    });

    test("the retriever ranks when its file is served without the WebAssembly type, as a host might serve it", async () => {
      wasmType = "application/octet-stream";
      try {
        await open();
        const at = served.length;
        await type(A);
        await enter();
        await ranked();
        assert.ok((await look()).cards > 0);
        const wasm = served.slice(at).filter((s) => s.path.endsWith(".wasm"));
        assert.equal(wasm.length, 1);
        assert.equal(wasm[0].type, "application/octet-stream");
        assert.ok(wasm[0].path.startsWith(`${BASE}assets/retrieve-`), wasm[0].path);
      } finally {
        wasmType = TYPES[".wasm"];
      }
    });

    // What the host sees: a font file is fetched when text on screen needs
    // another alphabet, the typed question's included.
    test("typing a letter of another alphabet fetches a font file for it, and an ASCII question none", async () => {
      await open();
      await page.eval(`document.fonts.ready.then(() => true)`);
      const at = served.length;
      await type(NOWORD);
      await settle();
      await page.eval(`document.fonts.ready.then(() => true)`);
      assert.deepEqual(fontsSince(at), [], "an ASCII question fetched a font file");
      await type("Łódź");
      const end = Date.now() + 5000;
      while (fontsSince(at).length === 0 && Date.now() < end) await sleep(40);
      const fetched = fontsSince(at);
      assert.ok(fetched.length > 0 && fetched.every((p) => /^\/aftergreen\/assets\/fraunces-latin-ext-/.test(p)), `fetched for the typed letters: ${fetched.join(", ")}`);
    });

    test("every request DevTools reported for the page was a GET of one of its own files, and none of the searched questions is in storage, the address, title or history", async () => {
      await open();
      await type(SENTINEL);
      await enter();
      await ranked();
      checkRequests(requests.slice(from.requests));
      // Every response at this width: 200, from under the base; the
      // retriever with its type when served with it; and nothing blocked.
      const answered = responses.slice(from.responses).filter((r) => !r.url.startsWith("data:"));
      assert.ok(answered.length > 0);
      for (const r of answered) {
        assert.equal(r.status, 200, `a ${r.status} response`);
        assert.ok(new URL(r.url).pathname.startsWith(BASE), "a response from outside the base");
      }
      assert.ok(answered.some((r) => new URL(r.url).pathname.startsWith(`${BASE}assets/retrieve-`) && r.type === "application/wasm"), "the retriever was not served from under the base");
      assert.deepEqual(violations.slice(from.violations), [], "a Content-Security-Policy violation");
      assert.deepEqual(consoleOut.slice(from.console), [], "console output");
      assert.deepEqual(errors.slice(from.errors), [], "page errors");
      const kept = await page.eval(`(async () => ({
        local: localStorage.length, session: sessionStorage.length, cookie: document.cookie,
        databases: (await indexedDB.databases()).length, caches: (await caches.keys()).length,
        href: location.href, title: document.title, name: window.name,
        policies: [...document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')].map((m) => m.content),
      }))()`);
      assert.deepEqual({ local: kept.local, session: kept.session, cookie: kept.cookie, databases: kept.databases, caches: kept.caches }, { local: 0, session: 0, cookie: "", databases: 0, caches: 0 });
      assert.equal(kept.href, `${base}${BASE}#ask/case-a`);
      assert.equal(kept.name, "");
      assert.deepEqual(kept.policies, [POLICY]);
      const { entries } = await page.send("Page.getNavigationHistory");
      for (const e of [...entries, { url: kept.href, title: kept.title }]) {
        for (const q of [A, B, C, D, GOAL, COMMON, NOWORD, SENTINEL, WORD, "npm error"]) {
          assert.ok(![e.url, decoded(e.url), e.title].some((s) => s.includes(q)), "a question in the address, title or history");
        }
      }
      // The question box as the browser holds it: no spellcheck, no
      // autocomplete (on the box and its form), and not translated.
      const box = await page.eval(`(() => { const q = document.querySelector("#ask-q"); return { spellcheck: q.spellcheck, autocomplete: q.getAttribute("autocomplete"), form: q.form?.getAttribute("autocomplete"), untranslated: q.closest("[translate]")?.getAttribute("translate") }; })()`);
      assert.deepEqual(box, { spellcheck: false, autocomplete: "off", form: "off", untranslated: "no" });
    });
  });
}

// The failures log their failed requests, so they are kept apart from the
// checks above that allow no console output.
describe("when a load fails, desktop", () => {
  let from = { console: 0, errors: 0 };
  before(async () => {
    from = { console: consoleOut.length, errors: errors.length };
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  });

  test("a ranking dropped by an edit shows nothing when its retriever fails to load, and the edited question is ranked once the load is tried again", async () => {
    await open();
    const hold = await holdWasm();
    try {
      await type(A);
      let paused = hold.paused();
      await enter();
      const first = await paused;
      await type(B);
      const failure = page.next("Network.loadingFailed");
      await hold.fail(first);
      await failure;
      await settle();
      const failed = await look();
      assert.equal(failed.refusal, null, "the dropped ranking's failure is shown");
      assert.equal(failed.status, "");
      assert.equal(failed.rankDisabled, false);
      paused = hold.paused();
      await enter();
      await hold.release(await paused);
      await ranked();
      assert.deepEqual((await look()).views, [B]);
    } finally {
      await hold.stop();
    }
  });

  test("a ranking whose retriever fails to load is refused, and Rank tries the load again", async () => {
    await open();
    const hold = await holdWasm();
    try {
      await type(A);
      let paused = hold.paused();
      await enter();
      await hold.fail(await paused);
      await waitFor(`!!document.querySelector(".qform .refusal")`, "the refusal");
      const refused = await look();
      assert.match(refused.refusal, /^The retriever could not be loaded/);
      assert.equal(refused.status, "");
      assert.equal(refused.rankDisabled, false);
      paused = hold.paused();
      await enter();
      await hold.release(await paused);
      await ranked();
      assert.deepEqual((await look()).views, [A]);
    } finally {
      await hold.stop();
    }
  });

  test("an edit keeps the refusal of an example that could not be loaded, and clears Rank's own", async () => {
    await page.send("Network.setBlockedURLs", { urls: ["*/assets/files-*.js"] });
    try {
      await navigate("ask/case-a");
      await waitFor(`!!document.querySelector(".qform .refusal")`, "the example's refusal");
      const shown = await look();
      assert.match(shown.refusal, /^The synthetic example could not be loaded/);
      await type(A);
      const edited = await look();
      assert.equal(edited.refusal, shown.refusal, "the edit cleared the example's refusal");
      assert.deepEqual(edited.slots, ["not chosen", "not chosen", "not chosen"]);
      await enter();
      assert.match((await look()).refusal, /^Choose all three files first/);
      await type(C);
      assert.equal((await look()).refusal, null, "the edit kept Rank's refusal");
    } finally {
      await page.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  test("nothing but the failed loads was logged, and there was no page error", () => {
    assert.ok(consoleOut.slice(from.console).length > 0);
    assert.deepEqual([...new Set(consoleOut.slice(from.console))], ["network error"]);
    assert.deepEqual(errors.slice(from.errors), [], "page errors");
  });
});

test("every request DevTools reported for the page in the run was one of its own files, and once Chrome has closed itself its profile holds none of the searched questions", async (t) => {
  // The last page holds a question in its box when Chrome writes its session.
  await open();
  await type(SENTINEL);
  await enter();
  await ranked();
  checkRequests(requests);
  assert.ok(await browser.close(), "Chrome did not close itself, so it may not have written its session");
  // The search finds what Chrome does keep: the page's address, in the
  // session files that would hold the box's state.
  const control = holding(browser.profile, [`${base}${BASE}#ask/case-a`]);
  t.diagnostic(`the page's address is in ${control.join(", ")}`);
  assert.ok(control.some((p) => p.includes(`${sep}Sessions${sep}`)), "the search did not find the page's address in Chrome's session files");
  assert.deepEqual(holding(browser.profile, traces([SENTINEL, A, C, D, GOAL, COMMON, NOWORD])), [], "a question in Chrome's profile");
});
