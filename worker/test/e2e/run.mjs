// The hosted product end to end, locally: npm run test:e2e (after
// npm run assets, which builds the hosted web build the Worker serves).
//
// wrangler dev runs the end-to-end Worker (test/e2e/worker.ts: the real app,
// with GitHub replaced at the network by the stand-in in test/fake-github.ts)
// on http://localhost:8790, with a throwaway local D1 database. Headless
// Chrome, driven through its DevTools pipe with a throwaway profile in which
// no host name but localhost resolves, then does what a person would:
//  1. signs in with GitHub. GitHub's authorize page is answered by this
//     script as GitHub answers an approval: a redirect to the callback, with
//     a code that the stand-in accepts for that PKCE challenge;
//  2. saves a made-up failed run's address as an investigation;
//  3. reads the run from GitHub (a second authorization), and sees its
//     attempt and jobs;
//  4. chooses one of its two failed jobs;
//  5. gets that job's log (a third authorization) and sees it in the
//     evidence view: the size and SHA-256 of the stand-in's log file, the
//     same SHA-256 computed again in the tab, the numbered lines and the
//     markers; then builds its bundle in the tab and downloads it, through
//     Chrome's own downloads, into a throwaway folder, where the contract's
//     TypeScript validator checks it against the page and the stand-in;
//  6. reloads, and is told the log was not kept;
//  7. starts the other failed job's log and leaves the page while the server
//     still holds that read's token (the stand-in answers the log link four
//     seconds late): the read goes on without the page, and the token still
//     ends revoked;
//  8. saves a second run, whose one failed job has a real-log-shaped log
//     (web/scripts/shaped-log.ts: invented, about 206 KB and 1,930 lines,
//     with invented secrets), reads it and its log (two more
//     authorizations), and builds and downloads its bundle, which must hold
//     none of the secrets.
// Then it checks that:
//  - the stand-in received exactly the expected requests, and revoked each
//    token it issued;
//  - nothing reached the log host with a token;
//  - no token, refresh token, signed log address or signature is in any
//    address Chrome requested, any response it received, the page, the
//    console, wrangler's output or the database's files;
//  - the database holds no log text, and Chrome's profile holds no log text
//    once Chrome has closed itself.
// On each page, in both themes, at desktop and phone sizes, and with reduced
// motion, it also checks for: no horizontal overflow, nothing animating, no
// canvas, text contrast of at least 4.5:1 (3:1 for large text), and a
// visible focus ring on each control reached with Tab; and that on a phone
// the log's lines start within the first screen. Without reduced motion it
// checks that the welcome page answers the pointer and the scroll and then
// rests, and that the log page does not move.
//
// E2E_SCREENSHOTS=DIR saves a PNG of each page in each theme and size.
// Set CHROME to Chrome's executable if it is not found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateBundleV2 } from "../../../contracts/ts/bundle-v2.ts";
import { MARKERS, REPLACED, SENTINELS } from "../../../web/scripts/shaped-log.ts";

const WORKER = fileURLToPath(new URL("../..", import.meta.url));
const CONFIG = join(WORKER, "test", "e2e", "wrangler.jsonc");
const ASSETS = join(WORKER, "..", "web", "dist-worker", "index.html");
const ORIGIN = "http://localhost:8790";
const RUN_URL = "https://github.com/example-org/example-repo/actions/runs/7002";
const JOB = 90012;
// The job whose log link the stand-in answers late (test/e2e/worker.ts).
const SLOW_JOB = 90013;
// The run, and its one failed job, with the real-log-shaped log.
const SHAPED_RUN_URL = "https://github.com/example-org/example-repo/actions/runs/7003";
const SHAPED_JOB = 90021;
const CHROME =
  process.env.CHROME ||
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => existsSync(p));
const SHOTS = process.env.E2E_SCREENSHOTS || null;
// The title each audited page should have (web/src/components/hosted/HostedApp.svelte).
const TITLES = {
  welcome: "Aftergreen",
  investigations: "Investigations · Aftergreen",
  investigation: "Investigation · Aftergreen",
  log: "Job log · Aftergreen",
  "log-shaped": "Job log · Aftergreen",
  "log-not-kept": "Job log · Aftergreen",
  profile: "Your profile · Aftergreen",
};
const SIZES = [
  { name: "desktop", width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  { name: "phone", width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
];
const THEMES = ["light", "dark"];
// Text that only the made-up logs hold, and text that only their bundles
// hold (a redaction in place): none of it may be stored.
const LOG_TEXTS = ["tokenizer splits a quoted string", "parser case 1017 ", "A made-up long line", "Running 747 tests using 2 workers", "Bearer [REDACTED:authorization]"];
const WRANGLER_ENV = {
  ...process.env,
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true",
  WRANGLER_WRITE_LOGS: "false",
  WRANGLER_LOG: "log",
  X_LOCAL_EXPLORER: "false",
  X_LOCAL_OBSERVABILITY: "false",
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);

function wrangler(args, output) {
  const child = spawn(join(WORKER, "node_modules", ".bin", "wrangler"), args, { cwd: WORKER, env: WRANGLER_ENV, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => output.push(d.toString("utf8")));
  child.stderr.on("data", (d) => output.push(d.toString("utf8")));
  return child;
}
async function finished(child) {
  return new Promise((done) => child.once("exit", (code) => done(code)));
}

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
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
}

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), "aftergreen-e2e-chrome-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      // No host name but localhost resolves: github.com is answered by this
      // script (Fetch.requestPaused), and Chrome's own services reach nothing.
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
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
      "--lang=en-US",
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
  const devtools = new DevTools(chrome.stdio[3], chrome.stdio[4]);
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
  const { targetInfos } = await Promise.race([devtools.send("Target.getTargets", {}, { browser: true }), failed]);
  const targetId = targetInfos.find((t) => t.type === "page")?.targetId ?? (await devtools.send("Target.createTarget", { url: "about:blank" }, { browser: true })).targetId;
  devtools.session = (await devtools.send("Target.attachToTarget", { targetId, flatten: true }, { browser: true })).sessionId;
  return { page: devtools, profile, close };
}

// Every regular file under a folder that holds one of the texts, in UTF-8 or
// UTF-16LE.
function holding(dir, texts) {
  const needles = texts.flatMap((t) => [Buffer.from(t, "utf8"), Buffer.from(t, "utf16le")]);
  const found = [];
  const walk = (d) => {
    let names;
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        const bytes = readFileSync(p);
        if (needles.some((x) => bytes.includes(x))) found.push(p.slice(dir.length + 1));
      }
    }
  };
  walk(dir);
  return found;
}

// In the page: every problem with readability and motion on what is shown.
const AUDIT = `(() => {
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const rgba = (c) => {
    cx.clearRect(0, 0, 1, 1);
    cx.fillStyle = "rgba(0,0,0,0)";
    cx.fillStyle = c;
    cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const over = (t, b) => [0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3])).concat(1);
  const lum = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const background = (el) => {
    const stack = [];
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const b = rgba(getComputedStyle(e).backgroundColor);
      if (b[3] > 0) stack.push(b);
      if (b[3] >= 1) break;
    }
    let c = rgba(getComputedStyle(document.body).backgroundColor);
    for (const b of stack.reverse()) c = over(b, c);
    return c;
  };
  // Rendered and visible: not in a closed details, not hidden, and not the
  // visually hidden text meant for screen readers.
  const shown = (el) => el.getClientRects().length > 0 && el.checkVisibility({ visibilityProperty: true }) && !el.closest(".visually-hidden");
  const low = [];
  let checked = 0;
  for (const el of document.body.querySelectorAll("*")) {
    if (!shown(el) || el.closest(":disabled") || ["SCRIPT", "STYLE", "svg"].includes(el.tagName)) continue;
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const s = getComputedStyle(el);
    const bg = background(el);
    const fg = over(rgba(s.color), bg);
    const size = parseFloat(s.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    const r = ratio(fg, bg);
    checked++;
    if (r < (large ? 3 : 4.5)) low.push(el.tagName.toLowerCase() + "." + [...el.classList].join(".") + " " + JSON.stringify(el.textContent.trim().slice(0, 40)) + " " + r.toFixed(2));
  }
  const wide = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right <= innerWidth + 1 && r.left >= -1) continue;
    let clipped = false;
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(e).overflowX)) clipped = true;
    }
    if (!clipped) wide.push(el.tagName.toLowerCase() + "." + [...el.classList].join("."));
  }
  // The narrowest space between a term and its description, per row.
  let gap = Infinity;
  for (const dt of document.querySelectorAll("main dt")) {
    const dd = dt.nextElementSibling;
    if (!dd || !shown(dt)) continue;
    const a = dt.getBoundingClientRect(), b = dd.getBoundingClientRect();
    if (Math.abs(a.top - b.top) < 4) gap = Math.min(gap, b.left - a.right);
  }
  const viewer = document.querySelector(".viewer");
  // How much taller the page is than what it lays out: anything placed
  // outside its own box, such as a screen reader's label inside the log's
  // scrolling lines, would make it taller.
  let bottom = 0;
  for (const el of document.body.children) {
    if (el.tagName === "SCRIPT") continue;
    bottom = Math.max(bottom, el.getBoundingClientRect().bottom + scrollY + parseFloat(getComputedStyle(el).marginBottom));
  }
  bottom += parseFloat(getComputedStyle(document.body).paddingBottom) + parseFloat(getComputedStyle(document.body).marginBottom);
  return {
    checked,
    // (A page shorter than the window is as tall as the window.)
    extraHeight: Math.round(document.documentElement.scrollHeight - Math.max(bottom, document.documentElement.clientHeight)),
    low,
    gap: gap === Infinity ? null : Math.round(gap),
    viewerHeight: viewer ? Math.round(viewer.getBoundingClientRect().height) : null,
    // Where the log's lines start, from the page's top, and the window's height.
    viewerTop: viewer ? Math.round(viewer.getBoundingClientRect().top + scrollY) : null,
    innerHeight,
    title: document.title,
    description: document.querySelector('meta[name="description"]')?.getAttribute("content") ?? null,
    // A term's own width against the width of its text, if the text is cut.
    cutTerms: [...document.querySelectorAll("main dt")].filter((d) => shown(d) && d.scrollWidth > d.clientWidth + 1).length,
    wide: wide.slice(0, 10),
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    canvases: document.querySelectorAll("canvas").length,
    // Animations that could be seen: not those of elements that are not
    // rendered, such as a closed details' contents, which Chrome leaves
    // "running" without advancing them.
    running: document
      .getAnimations()
      .filter((a) => a.playState === "running" && a.effect?.target?.checkVisibility?.() !== false)
      .map((a) => [a.constructor.name, a.animationName ?? a.transitionProperty ?? "", a.effect?.target?.tagName?.toLowerCase() ?? "", String(a.effect?.target?.className ?? "").slice(0, 40), a.effect?.getTiming?.().duration ?? null, a.effect?.getTiming?.().iterations ?? null].join(" "))
      .slice(0, 8),
    motion: document.documentElement.dataset.motion ?? null,
    theme: document.documentElement.dataset.theme ?? null,
  };
})()`;

test("sign-in, a saved run, a failed job chosen from the run's jobs and its log, end to end in a browser, against a GitHub stand-in", { timeout: 300_000 }, async (t) => {
  assert.ok(existsSync(ASSETS), "no hosted web build: run npm run assets first");
  // The site's own files hold none of the log texts, so one found in Chrome's
  // profile or the database's files came from a log.
  assert.deepEqual(holding(join(ASSETS, ".."), LOG_TEXTS), [], "log text in the site's own files");
  assert.ok(CHROME, "Chrome not found: set CHROME");
  const persist = mkdtempSync(join(tmpdir(), "aftergreen-e2e-d1-"));
  // Where Chrome saves the bundles the test downloads.
  const downloads = mkdtempSync(join(tmpdir(), "aftergreen-e2e-downloads-"));
  const output = [];
  let dev = null;
  let browser = null;
  t.after(async () => {
    await browser?.close();
    if (browser) rmSync(browser.profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    if (dev && dev.exitCode === null) {
      dev.kill("SIGTERM");
      if (!(await within(finished(dev), 5000))) dev.kill("SIGKILL");
    }
    rmSync(persist, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    rmSync(downloads, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  });

  // The database, migrated as the real one is, and the Worker.
  const migrate = wrangler(["d1", "migrations", "apply", "aftergreen-e2e", "--local", "--persist-to", persist, "-c", CONFIG], output);
  assert.equal(await finished(migrate), 0, "the migrations did not apply");
  dev = wrangler(["dev", "-c", CONFIG, "--persist-to", persist, "--port", "8790", "--ip", "localhost", "--show-interactive-dev-session=false"], output);
  const ready = Date.now() + 60_000;
  for (;;) {
    try {
      const r = await fetch(`${ORIGIN}/api/me`);
      if (r.status === 200) break;
    } catch {
      // Not listening yet.
    }
    assert.ok(Date.now() < ready, "wrangler dev did not start");
    assert.equal(dev.exitCode, null, "wrangler dev exited");
    await sleep(250);
  }

  browser = await launch();
  const page = browser.page;
  const requested = [];
  const headers = [];
  const bodies = [];
  const consoleText = [];
  const exceptions = [];
  const authorizes = [];
  const api = new Map();
  page.on("Network.requestWillBeSent", (p) => {
    requested.push(p.request.url);
    if (p.request.url.startsWith(`${ORIGIN}/api/`)) api.set(p.requestId, p.request.url);
  });
  page.on("Network.responseReceivedExtraInfo", (p) => headers.push(Object.entries(p.headers).map(([k, v]) => `${k}: ${v}`)));
  page.on("Network.responseReceived", (p) => headers.push(Object.entries(p.response.headers).map(([k, v]) => `${k}: ${v}`)));
  page.on("Network.loadingFinished", (p) => {
    if (!api.has(p.requestId)) return;
    page
      .send("Network.getResponseBody", { requestId: p.requestId })
      .then((b) => bodies.push(b.base64Encoded ? Buffer.from(b.body, "base64").toString("latin1") : b.body))
      .catch(() => {});
  });
  page.on("Runtime.consoleAPICalled", (p) => consoleText.push(p.args.map((a) => String(a.value ?? a.description ?? "")).join(" ")));
  const networkLog = [];
  page.on("Log.entryAdded", (p) => (p.entry.source === "network" ? networkLog : consoleText).push(p.entry.source === "network" ? `${p.entry.text} ${p.entry.url ?? ""}` : p.entry.text));
  page.on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.text));
  // GitHub's authorize page, approving: back to the callback with the
  // stand-in's code for this challenge, and the state unchanged.
  // One read of this site's API can be made to fail, once (step 8); any
  // other request of this site that is paused goes on unchanged.
  let failOnce = null;
  page.on("Fetch.requestPaused", (p) => {
    const url = new URL(p.request.url);
    if (url.origin === ORIGIN) {
      if (failOnce !== null && p.request.method === "GET" && url.pathname === failOnce) {
        failOnce = null;
        page.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "ConnectionReset" }).catch(() => {});
      } else page.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
      return;
    }
    if (url.origin + url.pathname !== "https://github.com/login/oauth/authorize") {
      page.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      return;
    }
    const q = Object.fromEntries(url.searchParams);
    authorizes.push(q);
    const back = new URL(q.redirect_uri);
    back.searchParams.set("code", `e2e-${q.code_challenge}`);
    back.searchParams.set("state", q.state);
    page.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 302, responsePhrase: "Found", responseHeaders: [{ name: "Location", value: back.toString() }] }).catch(() => {});
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Log.enable");
  await page.send("Network.enable");
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "https://*", requestStage: "Request" }] });
  // Downloads go to the throwaway folder, and are reported.
  const downloaded = [];
  page.on("Browser.downloadWillBegin", (p) => downloaded.push({ guid: p.guid, name: p.suggestedFilename, url: p.url, state: "begun" }));
  page.on("Browser.downloadProgress", (p) => {
    const d = downloaded.find((e) => e.guid === p.guid);
    if (d) d.state = p.state;
  });
  await page.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, eventsEnabled: true }, { browser: true });
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "light" }] });
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  const pages = [];
  const snap = async (what) => pages.push({ what, html: await page.eval("document.documentElement.outerHTML"), href: await page.eval("location.href") });
  const waitFor = async (expression, what, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      try {
        if (await page.eval(expression)) return;
      } catch {
        // The document is being replaced.
      }
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; at ${await page.eval("location.hash").catch(() => "?")}`);
      await sleep(50);
    }
  };
  const h1 = () => page.eval(`document.querySelector("main h1")?.textContent.trim() ?? null`);
  const click = (selector) => page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error("no ${selector.replace(/"/g, "'")}"); e.click(); return true; })()`);
  const typeInto = async (selector, text) => {
    await page.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await page.send("Input.insertText", { text });
  };
  const frames = () => page.eval(`new Promise((done) => { let n = 0; const f = () => (++n < 4 ? requestAnimationFrame(f) : setTimeout(done, 120)); requestAnimationFrame(f); })`);
  // Enter, as a keyboard sends it: with its text, so that a focused button
  // is pressed (a raw key-down alone does not press it).
  const enter = async () => {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: String.fromCharCode(13) });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  };
  const key = async (key, code, keyCode, shift = false) => {
    const modifiers = shift ? 8 : 0;
    await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers });
  };

  // The whole page, as a window as tall as the page shows it, from its top;
  // then the window as it was. (A capture beyond the window lays out some
  // scrolling regions as if the window had no height.) Heights that follow
  // the window's (the log's lines region, the matches beside it, the main
  // region's least height) are first fixed at what they are in the real
  // window, so that the capture shows the page as laid out there.
  // Each pinned property is put back through the element's style object:
  // the page's Content-Security-Policy refuses a style attribute set whole
  // (and the lines region has a style of its own, its number column's width).
  const PIN = `(() => {
    for (const [selector, property] of [[".viewer", "maxHeight"], [".shapes-card", "maxHeight"], ["main", "minHeight"]]) {
      for (const e of document.querySelectorAll(selector)) {
        e.dataset.e2ePin = JSON.stringify([property, e.style[property]]);
        e.style[property] = getComputedStyle(e)[property];
      }
    }
  })()`;
  const UNPIN = `(() => {
    for (const e of document.querySelectorAll("[data-e2e-pin]")) {
      const [property, was] = JSON.parse(e.dataset.e2ePin);
      e.style[property] = was;
      delete e.dataset.e2ePin;
    }
  })()`;
  const capture = async (file, size) => {
    const scroll = await page.eval("[scrollX, scrollY]");
    await page.eval("window.scrollTo(0, 0)");
    await page.eval(PIN);
    const height = await page.eval("Math.ceil(document.documentElement.scrollHeight)");
    await page.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: Math.min(height, 7000), deviceScaleFactor: size.deviceScaleFactor, mobile: size.mobile });
    await frames();
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(SHOTS, `${file}.png`), Buffer.from(shot.data, "base64"));
    await page.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: size.deviceScaleFactor, mobile: size.mobile });
    await page.eval(UNPIN);
    await frames();
    await page.eval(`window.scrollTo(${scroll[0]}, ${scroll[1]})`);
  };
  // What is on screen now: for focus and for the log's lines.
  const screen = async (file) => {
    if (!SHOTS) return;
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(SHOTS, `${file}.png`), Buffer.from(shot.data, "base64"));
  };
  const setTheme = (theme, motion = "reduce") =>
    page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: motion }, { name: "prefers-color-scheme", value: theme }] });

  // The page in each theme and size: readable, still, and within the screen.
  const audits = [];
  // How many characters of a line's text fit with its time shown, per size.
  const timesRoom = {};
  const look = async (name) => {
    for (const theme of THEMES) {
      await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: theme }] });
      for (const size of SIZES) {
        await page.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: size.deviceScaleFactor, mobile: size.mobile });
        await frames();
        const a = await page.eval(AUDIT);
        audits.push({ name, theme, size: size.name, ...a });
        assert.equal(a.theme, theme, `${name}: the theme does not follow the system's`);
        assert.equal(a.motion, "still", `${name}: reduced motion is not followed`);
        assert.equal(a.canvases, 0, `${name}: a canvas`);
        assert.deepEqual(a.running, [], `${name} ${theme} ${size.name}: something is animating`);
        assert.deepEqual(a.wide, [], `${name} ${theme} ${size.name}: wider than the screen`);
        assert.deepEqual(a.low, [], `${name} ${theme} ${size.name}: text below the contrast minimum`);
        if (a.gap !== null) assert.ok(a.gap >= 10, `${name} ${theme} ${size.name}: a term ${a.gap}px from its description`);
        assert.equal(a.cutTerms, 0, `${name} ${theme} ${size.name}: a term is cut`);
        if (a.viewerHeight !== null) assert.ok(a.viewerHeight >= 300, `${name} ${theme} ${size.name}: the log's lines are ${a.viewerHeight}px high`);
        // On a phone the log's lines start within the first screen, with
        // room for ten of them or more.
        if (a.viewerTop !== null && size.name === "phone") assert.ok(a.viewerTop + 200 <= a.innerHeight, `${name} ${theme}: on a phone the log's lines start ${a.viewerTop}px down a ${a.innerHeight}px screen`);
        assert.ok(a.extraHeight <= 1, `${name} ${theme} ${size.name}: the page is ${a.extraHeight}px taller than its content`);
        // Each page has its own title, and none says "prototype" or promises
        // a baseline.
        assert.equal(a.title, TITLES[name], `${name}: the page's title`);
        assert.ok(!/prototype|baseline/i.test(`${a.title} ${a.description}`), `${name}: the title or description is the prototype's`);
        if (SHOTS) await capture(`${name}-${theme}-${size.name}`, size);
      }
    }
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "light" }] });
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await frames();
  };
  // Tab through the page: each control reached shows a focus ring.
  const focusRing = async (name, presses = 40) => {
    await page.eval(`document.activeElement?.blur(); window.scrollTo(0, 0)`);
    const reached = [];
    for (let i = 0; i < presses; i++) {
      await key("Tab", "Tab", 9);
      const f = await page.eval(`(() => {
        const e = document.activeElement;
        if (!e || e === document.body) return null;
        const s = getComputedStyle(e);
        return { tag: e.tagName.toLowerCase(), text: (e.textContent || e.getAttribute("aria-label") || e.id || "").trim().slice(0, 30), ring: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2, visible: e.matches(":focus-visible") };
      })()`);
      if (!f) continue;
      reached.push(f);
      assert.ok(f.ring && f.visible, `${name}: no focus ring on ${f.tag} ${JSON.stringify(f.text)}`);
    }
    assert.ok(reached.length >= 3, `${name}: Tab reached ${reached.length} controls`);
    return reached.length;
  };
  // The same in both themes, at desktop size; the page is left in the light
  // theme.
  const focusRings = async (name, presses) => {
    for (const theme of THEMES) {
      await setTheme(theme);
      await frames();
      await focusRing(`${name}, ${theme}`, presses);
    }
    await setTheme("light");
    await frames();
  };
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });

  // Motion: wait until nothing that can be seen is animating, and move the
  // mouse.
  const visibleRunning = `document.getAnimations().filter((a) => a.playState === "running" && a.effect?.target?.checkVisibility?.() !== false).length`;
  const settle = async (what, ms = 4000) => {
    const start = Date.now();
    await frames();
    await waitFor(`${visibleRunning} === 0`, `${what} to come to rest`, ms);
    return Date.now() - start;
  };
  const mouse = (x, y) => page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });

  // A bundle, built in the tab and downloaded through Chrome's downloads:
  // the file must pass the contract's TypeScript validator with the digest
  // the page shows, hold the run read's facts and the stand-in's log, and be
  // what the page lists.
  const DISPLAYED = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
  const shownText = (text) => text.replace(DISPLAYED, (c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
  const makeBundle = async (want) => {
    const button = `[...document.querySelectorAll(".bundle-card button")].find((b) => b.textContent.trim() === "Build the bundle")`;
    await waitFor(`${button} !== undefined`, "the bundle's button");
    const started = Date.now();
    await page.eval(`${button}.click()`);
    await waitFor(`document.querySelector(".bundle-card a[download]") !== null || document.querySelector(".bundle-card .problem") !== null`, "the bundle", 30_000);
    const ms = Date.now() - started;
    const shown = await page.eval(`(() => {
      const card = document.querySelector(".bundle-card");
      const a = card.querySelector("a[download]");
      const focused = document.activeElement === card.querySelector("h2");
      for (const d of card.querySelectorAll("details")) d.open = true;
      return {
        problem: card.querySelector(".problem")?.textContent ?? null,
        chips: [...card.querySelectorAll(".chip")].map((c) => c.textContent),
        digest: card.querySelector("code.sha")?.textContent ?? null,
        href: a?.getAttribute("href") ?? null,
        file: a?.getAttribute("download") ?? null,
        kept: [...card.querySelectorAll(".kept li")].map((li) => [Number(li.querySelector(".jump").textContent.replace(" in the log", "").replace(/[^0-9]/g, "")), li.querySelector(".kept-text").textContent]),
        text: card.innerText,
        focused,
      };
    })()`);
    assert.equal(shown.problem, null, `no bundle: ${shown.problem}`);
    assert.deepEqual(shown.chips, ["Evidence bundle v2, checked", "Redacted by Aftergreen's rules", "Kept on this page only"]);
    assert.ok(shown.focused, "focus is not on the bundle's heading");
    assert.match(shown.href, /^blob:http:\/\/localhost:8790\/[0-9a-f-]{36}$/);
    await page.eval(`document.querySelector(".bundle-card a[download]").click()`);
    const end = Date.now() + 15_000;
    while (!downloaded.some((d) => d.name === shown.file && d.state === "completed")) {
      assert.ok(Date.now() < end, `the download of ${shown.file} did not complete`);
      await sleep(50);
    }
    const bytes = new Uint8Array(readFileSync(join(downloads, shown.file)));
    const v = await validateBundleV2(bytes);
    assert.ok(v.ok, `the downloaded bundle is refused: ${v.code} at ${v.pointer}`);
    assert.equal(v.evidenceSha256, shown.digest, "the page's digest is not the file's");
    const doc = JSON.parse(Buffer.from(bytes).toString("utf8"));
    assert.equal(shown.file, `aftergreen-bundle-v2-${doc.case_id}.json`);
    const run = doc.runs[0];
    assert.deepEqual(
      [doc.schema, doc.evidence_class, doc.collection.metadata_authentication, run.repository.id, run.repository.full_name, run.workflow.id, run.run_id, run.run_attempt, run.event, run.branch, run.job.id, run.job.name],
      ["aftergreen.bundle.v2", "collected_public", "github_app_user", 99, "example-org/example-repo", 1234, want.runId, 1, "push", "main", want.jobId, want.name],
    );
    const src = doc.sources.find((s) => s.kind === "job_log");
    assert.deepEqual(
      [src.status, src.extent, src.received_bytes, src.received_sha256, src.line_count, src.authentication, src.transfer],
      ["present", "complete", want.expected.bytes, want.expected.sha256, want.total, "github_app_user", "relayed"],
    );
    assert.deepEqual(doc.sources.filter((s) => s.status === "missing").map((s) => `${s.kind}:${s.missing_reason}`).sort(), ["lockfile:not_collected", "manifest:not_collected", "workflow_file:not_collected"]);
    // The page lists the bundle's own lines, as the bundle has them; a
    // line's number goes to that line in the log.
    assert.deepEqual(shown.kept, src.lines.map((l) => [l.n, shownText(l.text)]));
    await page.eval(`document.querySelector(".bundle-card .kept li .jump").click()`);
    await waitFor(`document.activeElement?.dataset?.n === "${src.lines[0].n}"`, "the bundle's first line, in the log");
    // And back to the button it came from, which the button then leaves.
    await page.eval(`[...document.querySelectorAll(".tools button")].find((b) => b.textContent === "Back to the bundle").click()`);
    await waitFor(`document.activeElement === document.querySelector(".bundle-card .kept li .jump")`, "the way back to the bundle's list");
    assert.equal(await page.eval(`[...document.querySelectorAll(".tools button")].some((b) => b.textContent === "Back to the bundle")`), false, "the way back stays");
    // From the top of the page to the card.
    await page.eval(`document.activeElement?.blur(); window.scrollTo(0, 0); document.querySelector(".to-bundle").click()`);
    await waitFor(`document.activeElement === document.querySelector("#bundle-h")`, "the bundle's heading, from the top of the page");
    const cardTop = await page.eval(`document.querySelector(".bundle-card").getBoundingClientRect().top`);
    assert.ok(cardTop >= 60 && cardTop < 200, `from the top of the page, the bundle's card is ${cardTop}px down`);
    // The download row's margin is the card's own, not the account pages'.
    assert.equal(await page.eval(`getComputedStyle(document.querySelector(".bundle-card .actions")).marginTop`), "4px");
    return { ms, doc, src, text: shown.text, bytes, file: shown.file };
  };

  // The welcome page, signed out: the real flow, and none of the demo.
  await page.send("Page.navigate", { url: `${ORIGIN}/` });
  await waitFor(`document.querySelector('main a[href="/api/auth/login"]') !== null`, "the welcome page's sign-in");
  assert.equal(await h1(), "Look into a failed GitHub Actions run");
  const welcomeText = await page.eval("document.body.innerText");
  for (const demo of ["Open a saved view", "Pause", "synthetic demo", "Ask a question"]) assert.ok(!welcomeText.includes(demo), `the welcome page shows "${demo}"`);
  await snap("welcome");
  await look("welcome");
  await focusRings("welcome", 6);
  // Without reduced motion the welcome page answers the pointer and the
  // scroll, then rests: nothing moves on its own.
  const picture = `(() => {
    const s = getComputedStyle(document.querySelector(".picture"));
    return { k: Math.round(Number(s.getPropertyValue("--k")) * 100) / 100, transform: s.transform, card: getComputedStyle(document.querySelector(".columns .card")).transform };
  })()`;
  const motionShots = async (name, size = SIZES[0]) => {
    if (!SHOTS) return;
    for (const theme of THEMES) {
      await setTheme(theme, "no-preference");
      await settle(name);
      await screen(`${name}-${theme}-${size.name}`);
    }
    await setTheme("light", "no-preference");
    await settle(name);
  };
  await setTheme("light", "no-preference");
  await mouse(5, 5);
  const restMs = await settle("the welcome page");
  assert.equal(await page.eval(`document.documentElement.dataset.motion ?? null`), null);
  const rest = await page.eval(picture);
  assert.equal(rest.k, 0, "at the top, the picture is not the log");
  await motionShots("welcome-motion-rest");
  // The pointer over the picture: it leans toward the pointer and folds
  // into the bundle.
  const box = await page.eval(`(() => { const r = document.querySelector(".picture").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  // A pointer that only crosses it does not fold it.
  await mouse(box.x + box.w * 0.5, box.y + box.h * 0.5);
  await mouse(5, 5);
  await settle("the picture after a pointer crossed it");
  assert.equal((await page.eval(picture)).k, 0, "a pointer crossing the picture folded it");
  await mouse(box.x + box.w * 0.85, box.y + box.h * 0.25);
  await mouse(box.x + box.w * 0.9, box.y + box.h * 0.2);
  await waitFor(`Number(getComputedStyle(document.querySelector(".picture")).getPropertyValue("--k")) > 0`, "the picture to fold under a resting pointer");
  const pointerMs = await settle("the picture under the pointer");
  const under = await page.eval(picture);
  assert.equal(under.k, 1, "under the pointer the picture is not the bundle");
  assert.notEqual(under.transform, rest.transform, "the picture does not lean toward the pointer");
  await motionShots("welcome-motion-pointer");
  // Away again: the log, standing straight.
  await mouse(5, 5);
  await settle("the picture after the pointer left");
  const away = await page.eval(picture);
  assert.deepEqual([away.k, away.transform], [0, rest.transform], "the picture did not come back");
  // The scroll folds it once the page is 80 px down, and unfolds it once
  // the page is back within 40 px: it rests folded or not, never halfway,
  // and a small movement back does not turn it.
  const scrolledTo = async (y, what) => {
    await page.eval(`window.scrollTo(0, ${y})`);
    await settle(what);
    return (await page.eval(picture)).k;
  };
  assert.ok((await page.eval("document.documentElement.scrollHeight - innerHeight")) >= 110, "the welcome page does not scroll far enough to fold the picture");
  const folds = [await scrolledTo(60, "the picture, 60 px down"), await scrolledTo(110, "the picture, 110 px down"), await scrolledTo(60, "the picture, back to 60 px"), await scrolledTo(0, "the picture, at the top again")];
  assert.deepEqual(folds, [0, 1, 1, 0], "the scroll did not fold and unfold the picture as it should");
  // A card of text does not lean under the pointer; only its light moves.
  const cardAt = await page.eval(`(() => { const c = document.querySelector(".columns .card"); c.scrollIntoView({ block: "center" }); const r = c.getBoundingClientRect(); return [r.left + r.width * 0.8, r.top + r.height * 0.3]; })()`);
  await mouse(cardAt[0], cardAt[1]);
  await mouse(cardAt[0] + 4, cardAt[1] + 2);
  await settle("a card under the pointer");
  const cardUnder = await page.eval(`(() => { const c = document.querySelector(".columns .card"); return { transform: getComputedStyle(c).transform, gx: c.style.getPropertyValue("--gx") }; })()`);
  assert.equal(cardUnder.transform, "none", "a card of text leans under the pointer");
  assert.notEqual(cardUnder.gx, "", "the card's light does not follow the pointer");
  await mouse(5, 5);
  assert.equal(await scrolledTo(0, "the welcome page, at the top again"), 0);
  // On a phone the picture is below the introduction: the same, from where
  // it is wholly on screen (at the top, on this phone's 844 px screen).
  const phone = SIZES[1];
  await page.send("Emulation.setDeviceMetricsOverride", { width: phone.width, height: phone.height, deviceScaleFactor: phone.deviceScaleFactor, mobile: phone.mobile });
  await frames();
  const startAt = await page.eval(`Math.max(0, document.querySelector(".picture-slot").getBoundingClientRect().bottom + scrollY + 24 - innerHeight)`);
  assert.equal(await scrolledTo(startAt, "the picture on a phone"), 0, "on a phone the picture folded before it was wholly on screen");
  await motionShots("welcome-motion-phone-start", phone);
  const phoneFolds = [await scrolledTo(startAt + 110, "the picture on a phone, 110 px on"), await scrolledTo(startAt + 60, "the picture on a phone, back to 60 px on")];
  assert.deepEqual(phoneFolds, [1, 1], "on a phone the scroll did not fold the picture as it should");
  await motionShots("welcome-motion-phone-folded", phone);
  await page.eval("window.scrollTo(0, 0)");
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  // With reduced motion: the bundle, still, and the pointer moves nothing.
  // (The page takes the change of setting at its next frame.)
  await setTheme("light");
  await frames();
  await mouse(box.x + box.w * 0.85, box.y + box.h * 0.25);
  await frames();
  const still = await page.eval(picture);
  assert.deepEqual([still.k, still.transform, still.card], [1, "none", "none"], "with reduced motion the picture or a card moved");
  await mouse(5, 5);

  // 1. Sign-in.
  await click('main a[href="/api/auth/login"]');
  await waitFor(`location.hash === "#investigations" && document.querySelector("#inv-title") !== null`, "the investigations page after sign-in");
  assert.equal(authorizes.length, 1);
  assert.equal(authorizes[0].client_id, "Iv23liE2eTestOnly000");
  assert.equal(authorizes[0].redirect_uri, `${ORIGIN}/api/auth/callback`);
  assert.equal(authorizes[0].code_challenge_method, "S256");
  assert.equal(authorizes[0].login, undefined, "sign-in suggested an account");
  assert.match(await page.eval(`document.querySelector("header nav").textContent`), /e2e-user/);

  // 2. A saved run.
  await typeInto("#inv-title", "Quoted strings fail to tokenize");
  await typeInto("#inv-run", RUN_URL);
  await click('form button[type="submit"]');
  await waitFor(`/^#investigations\\/[A-Za-z0-9_-]{22}$/.test(location.hash) && document.querySelector("main h1")?.textContent === "Quoted strings fail to tokenize"`, "the saved investigation");
  const id = (await page.eval("location.hash")).split("/")[1];
  assert.match(await page.eval("document.body.innerText"), /Nothing has been read from GitHub for this investigation yet\./);
  await waitFor(`document.querySelector('a[href="/api/investigations/${id}/run/authorize"]') !== null`, "the run read's start");
  await page.send("Page.navigate", { url: `${ORIGIN}/#investigations` });
  await waitFor(`document.querySelectorAll(".items .item").length === 1`, "the saved investigation in the list");
  await snap("investigations");
  await look("investigations");
  await page.send("Page.navigate", { url: `${ORIGIN}/#investigations/${id}` });
  await waitFor(`document.querySelector('a[href="/api/investigations/${id}/run/authorize"]') !== null`, "the run read's start");

  // 3. The run read: a second authorization, for the signed-in account.
  await click(`a[href="/api/investigations/${id}/run/authorize"]`);
  await waitFor(`location.hash === "#investigations/${id}/run/receive" && document.querySelector("fieldset.jobs") !== null`, "the run read");
  assert.equal(authorizes.length, 2);
  assert.equal(authorizes[1].login, "e2e-user");
  const runText = await page.eval(`document.querySelector('section[aria-labelledby="run-h"]').innerText`);
  for (const want of ["CI", ".github/workflows/ci.yml", "Tokenize quoted strings", "1 of 1", "failed", "push", "main", "0123456", "4: 1 succeeded, 2 failed, 1 skipped"]) {
    assert.ok(runText.includes(want), `the run panel lacks ${want}`);
  }
  assert.match(await page.eval("document.body.innerText"), /GitHub confirmed that it revoked the token used for the read; the server kept no copy of it\./);

  // 4. Two failed jobs: none is chosen until the user chooses.
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('fieldset.jobs input[type="radio"]')].map((r) => [r.id, r.checked])`), [
    ["job-90012", false],
    ["job-90013", false],
  ]);
  assert.match(await page.eval(`document.querySelector('section[aria-labelledby="log-h"]').innerText`), /Choose a failed job above\./);
  await click(`#job-${JOB}`);
  await waitFor(`document.querySelector('a[href="/api/investigations/${id}/jobs/${JOB}/log/authorize"]') !== null`, "the chosen job's log start");
  assert.equal(await page.eval(`document.querySelector("#job-${JOB}").checked`), true);
  // From the keyboard: the arrow keys move through the jobs, each pick is
  // saved, and focus stays on the job picked while it saves.
  await page.eval(`document.querySelector("#job-${JOB}").focus()`);
  await key("ArrowDown", "ArrowDown", 40);
  assert.equal(await page.eval(`document.activeElement?.id`), `job-${SLOW_JOB}`, "focus left the failed jobs while a pick was saved");
  await waitFor(`document.querySelector('a[href="/api/investigations/${id}/jobs/${SLOW_JOB}/log/authorize"]') !== null`, "the other job's log start");
  assert.equal(await page.eval(`document.activeElement?.id`), `job-${SLOW_JOB}`, "focus left the failed jobs after a pick was saved");
  await key("ArrowUp", "ArrowUp", 38);
  await waitFor(`document.querySelector('a[href="/api/investigations/${id}/jobs/${JOB}/log/authorize"]') !== null`, "the chosen job's log start again");
  assert.equal(await page.eval(`document.activeElement?.id`), `job-${JOB}`);
  await snap("investigation");
  await look("investigation");
  await focusRings("investigation");
  for (const theme of THEMES) {
    await setTheme(theme);
    await page.eval(`document.querySelector('a[href="/api/investigations/${id}/jobs/${JOB}/log/authorize"]').focus({ focusVisible: true })`);
    await page.eval(`document.activeElement.scrollIntoView({ block: "center" })`);
    await frames();
    assert.ok(await page.eval(`document.activeElement.matches(":focus-visible")`), "the log's start shows no focus ring");
    await screen(`focus-investigation-${theme}-desktop`);
  }
  await setTheme("light");

  // 5. The log: a third authorization, the download, and the evidence view.
  await click(`a[href="/api/investigations/${id}/jobs/${JOB}/log/authorize"]`);
  await waitFor(`location.hash === "#investigations/${id}/jobs/${JOB}/log/receive" && document.querySelectorAll(".viewer .row").length > 0`, "the evidence view", 30_000);
  assert.equal(authorizes.length, 3);
  assert.equal(authorizes[2].login, "e2e-user");
  await waitFor(`document.body.innerText.includes("they match")`, "the tab's SHA-256");
  const state = await (await fetch(`${ORIGIN}/__e2e/state`)).json();
  const expected = state.logs.find((l) => l.jobId === JOB);
  assert.ok(expected, "the stand-in has no log for the job");
  const view = await page.eval(`(() => {
    const dd = (label) => [...document.querySelectorAll('section[aria-labelledby="source-h"] dt')].find((d) => d.textContent === label)?.nextElementSibling?.textContent.trim() ?? null;
    return {
      h1: document.querySelector("main h1").textContent,
      size: dd("Size"),
      complete: dd("Complete"),
      sha: document.querySelector('section[aria-labelledby="source-h"] code.sha').textContent,
      lines: dd("Lines"),
      token: dd("Token"),
      range: document.querySelector(".range").textContent.trim(),
      rows: document.querySelectorAll(".viewer .row").length,
      // The text shown, without the screen reader's label.
      first: [...document.querySelector('.viewer .row[data-n="1"] .b').childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(""),
      firstLabel: document.querySelector('.viewer .row[data-n="1"] .b .visually-hidden')?.textContent ?? null,
      chips: [...document.querySelectorAll(".chips .chip")].map((c) => c.textContent),
      shapes: [...document.querySelectorAll(".shapes .what")].map((w) => w.textContent),
    };
  })()`);
  assert.equal(view.h1, "test (node 22)");
  // The components' rules hold against the account pages' wider ones: the
  // go-to-line problem in coral, and the names of the steps not built yet in
  // ink, below their introduction.
  const own = await page.eval(`(() => {
    const color = (sel) => getComputedStyle(document.querySelector(sel)).color;
    return { goto: color("#goto-problem") === color(".chip.warn"), dt: color(".not-yet dt") === color("body"), dl: getComputedStyle(document.querySelector(".not-yet dl")).marginTop };
  })()`);
  assert.deepEqual(own, { goto: true, dt: true, dl: "12px" }, "a component's rule lost to the account pages'");
  assert.equal(view.sha, expected.sha256, "the page's SHA-256 is not the log file's");
  assert.ok(view.size.startsWith(`${expected.bytes.toLocaleString("en")} bytes`), `size ${view.size}`);
  assert.match(view.complete, /^Complete\./);
  assert.deepEqual(view.chips, ["Raw text, not an evidence bundle", "Not redacted", "Kept on this page only"]);
  assert.match(view.token, /^GitHub confirmed that it revoked the token used for this read, which the download did not need\./);
  const total = 9 + 1180 + 5 + 4;
  assert.ok(view.lines.startsWith(total.toLocaleString("en")), `lines ${view.lines}`);
  assert.equal(view.range, `Lines 1 to 1,000 of ${total.toLocaleString("en")}`);
  assert.equal(view.rows, 1000);
  assert.equal(view.first, "##[group]Run actions/checkout@v4");
  // A step's start, marked on screen by a rule, is named for a screen reader.
  assert.equal(view.firstLabel, "step start: ");
  // From the keyboard: "Later lines" reaches the last lines and keeps focus
  // when it can go no further; "Earlier lines" goes back.
  await page.eval(`[...document.querySelectorAll(".turns button")].find((b) => b.textContent === "Later lines").focus()`);
  await enter();
  await waitFor(`document.querySelector(".range").textContent.trim().startsWith("Lines 1,001 to")`, "the later lines");
  assert.deepEqual(await page.eval(`[document.activeElement?.textContent, document.activeElement?.getAttribute("aria-disabled")]`), ["Later lines", "true"], "focus left Later lines");
  await enter();
  assert.ok((await page.eval(`document.querySelector(".range").textContent.trim()`)).startsWith("Lines 1,001 to"));
  await key("Tab", "Tab", 9, true);
  assert.equal(await page.eval(`document.activeElement?.textContent`), "Earlier lines");
  await enter();
  await waitFor(`document.querySelector(".range").textContent.trim().startsWith("Lines 1 to")`, "the earlier lines");
  assert.deepEqual(view.shapes, [
    "Lines holding ##[error]",
    "Lines starting npm ERR! or npm error",
    "Lines starting Error: or a name ending in Error:, such as TypeError:",
    "Lines saying Process completed with exit code N, N not 0",
  ]);
  // The last line, through its marker: the second page, focused.
  await page.eval(`[...document.querySelectorAll(".shapes .jump")].find((b) => b.textContent === "line ${total.toLocaleString("en")}").click()`);
  await waitFor(`document.activeElement?.dataset?.n === "${total}"`, "the last line, focused");
  // Its markers are named for a screen reader, before the text.
  assert.equal(await page.eval(`document.activeElement.querySelector(".b").textContent`), "##[error] line, non-zero exit code: ##[error]Process completed with exit code 1.");
  // The last lines' text, with a boxed code point written <U+XXXX> and the
  // screen reader's labels left out. The override itself is nowhere in the
  // page's text: it is shown, not applied.
  const tail = await page.eval(
    `[...document.querySelectorAll(".viewer .row")].slice(-4).map((r) => [...r.querySelector(".b").childNodes].map((n) => (n.nodeType === 3 ? n.textContent : n.nodeType === 1 && n.classList.contains("cp") ? "<" + n.textContent + ">" : "")).join(""))`,
  );
  assert.equal(await page.eval(`document.querySelector("main").textContent.includes(String.fromCodePoint(0x202e))`), false);
  assert.deepEqual(tail, [
    "Error: 1 test failed",
    `A made-up line holding a right-to-left override: <U+202E>abc`,
    `A made-up long line: ${"lorem ipsum dolor sit amet ".repeat(12).trim()}`,
    "##[error]Process completed with exit code 1.",
  ]);
  assert.equal(await page.eval(`document.querySelector(".range").textContent.trim()`), `Lines 1,001 to ${total.toLocaleString("en")} of ${total.toLocaleString("en")}`);
  // Times, and a line by its number.
  await click(".toggle input");
  await waitFor(`document.querySelector('.viewer .row .t')?.textContent.startsWith("2026-12-05T10:")`, "the lines' times");
  // On a phone the time goes above the line's text, which keeps its width.
  for (const size of SIZES) {
    await page.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: size.deviceScaleFactor, mobile: size.mobile });
    await frames();
    const fit = await page.eval(`(() => {
      const row = [...document.querySelectorAll(".viewer .row")].find((r) => r.querySelector(".t")?.textContent);
      const b = row.querySelector(".b"), t = row.querySelector(".t");
      const c = document.createElement("canvas").getContext("2d");
      c.font = getComputedStyle(b).font;
      return { chars: Math.floor(b.getBoundingClientRect().width / c.measureText("0").width), above: t.getBoundingClientRect().bottom <= b.getBoundingClientRect().top + 1 };
    })()`);
    assert.ok(fit.chars >= 20, `${size.name}: with times shown, a line's text has room for ${fit.chars} characters`);
    if (size.name === "phone") assert.ok(fit.above, "phone: the time is not above the text");
    if (SHOTS && size.name === "phone") await screen("log-times-light-phone");
    timesRoom[size.name] = fit.chars;
  }
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await click(".toggle input");
  await typeInto("#goto-line", "5");
  await click(".goto button");
  await waitFor(`document.activeElement?.dataset?.n === "5"`, "line 5, focused");
  // On a phone the matches fold into one line above the log, which says how
  // many lines look like errors, and the buttons beside the log go from one
  // to the next.
  {
    const phone = SIZES[1];
    await page.send("Emulation.setDeviceMetricsOverride", { width: phone.width, height: phone.height, deviceScaleFactor: phone.deviceScaleFactor, mobile: phone.mobile });
    await frames();
    const folded = await page.eval(`(() => { const d = document.querySelector("details.shapes-card"); return d ? { open: d.open, summary: d.querySelector("summary").textContent } : null; })()`);
    assert.equal(folded?.open, false, "on a phone the matches are not folded");
    // Lines 1,194, 1,195 and 1,198 of the stand-in's log.
    assert.equal(folded.summary, "Lines that look like errors3 lines");
    await page.eval(`document.activeElement?.blur(); document.querySelector(".viewer").scrollTop = 0; window.scrollTo(0, 0)`);
    // From the keyboard, focus stays on the button, so each press goes on
    // to the next line that looks like an error, and says which.
    const errorButton = (name) => `[...document.querySelectorAll(".hits button")].find((b) => b.textContent === ${JSON.stringify(name)})`;
    const reached = `Number(document.querySelector(".viewer .row.target")?.dataset.n ?? 0)`;
    await page.eval(`${errorButton("Next error line")}.focus()`);
    await enter();
    await waitFor(`${reached} > 5`, "the next line that looks like an error");
    const steps = [await page.eval(reached)];
    await enter();
    await waitFor(`${reached} > ${steps[0]}`, "the line after it that looks like an error");
    steps.push(await page.eval(reached));
    assert.deepEqual(steps, [1194, 1195], "Next error, pressed twice");
    assert.equal(await page.eval(`document.activeElement?.textContent`), "Next error line", "focus left Next error");
    assert.ok(await page.eval(`document.querySelector(".viewer .row.target").classList.contains("hit")`), `line ${steps[1]} does not look like an error`);
    assert.equal(await page.eval(`document.querySelector('div.visually-hidden[role="status"]').textContent.trim()`), "Line 1,195: error message.", "the step is not said");
    // Once the reader scrolls the lines, the buttons count from the line in
    // the middle of the region: at the top of these lines, none above looks
    // like an error, and the next is the first again.
    await page.eval(`document.querySelector(".viewer").scrollTop = 0`);
    await frames();
    assert.equal(await page.eval(`${errorButton("Previous error line")}.getAttribute("aria-disabled")`), "true", "after a scroll to the top, Previous error counts from the line last reached");
    await page.eval(`${errorButton("Next error line")}.click()`);
    await waitFor(`${reached} === 1194`, "the first line that looks like an error, from the top of these lines");
    // Counting from the middle line, not from these lines' start: with the
    // region made as high as lines 1,196 to 1,198 (through CSSOM, as the
    // captures' pins are) and scrolled to its end, its middle line lies
    // between 1,195 and 1,198, so Previous goes back to 1,195 and Next on to
    // 1,198. From the start, Previous would be off and Next would give 1,194.
    const toEnd = `(() => { const v = document.querySelector(".viewer"); v.scrollTop = v.scrollHeight; return [v.scrollTop, v.scrollHeight, v.clientHeight]; })()`;
    const middleRow = `(() => { const v = document.querySelector(".viewer"); const middle = v.scrollTop + v.clientHeight / 2; return Number([...v.children].filter((r) => r.offsetTop <= middle).pop()?.dataset.n ?? 0); })()`;
    const three = await page.eval(`(() => { const v = document.querySelector(".viewer"); const h = [1196, 1197, 1198].reduce((h, n) => h + v.querySelector('.row[data-n="' + n + '"]').offsetHeight, 0); v.style.maxHeight = h + "px"; return h; })()`);
    await waitFor(`document.querySelector(".viewer").offsetHeight <= ${three + 1}`, "the lines' region at the three lines' height");
    const atEnd = await page.eval(toEnd);
    await frames();
    const between = await page.eval(middleRow);
    const region = `(() => { const v = document.querySelector(".viewer"); const rows = [...v.children]; return { style: v.style.maxHeight, computed: getComputedStyle(v).maxHeight, transition: getComputedStyle(v).transition, client: v.clientHeight, scroll: v.scrollHeight, top: v.scrollTop, rows: rows.length, first: rows[0]?.dataset.n, last: rows.at(-1)?.dataset.n, tall: [1196, 1197, 1198].map((n) => v.querySelector('.row[data-n="' + n + '"]')?.offsetHeight) }; })()`;
    assert.ok(between === 1196 || between === 1197, `the middle line is ${between}, not between 1,195 and 1,198: ${JSON.stringify(await page.eval(region))} scrolled to its end: ${JSON.stringify(atEnd)}`);
    await page.eval(`${errorButton("Previous error line")}.click()`);
    await waitFor(`${reached} === 1195`, "the line before the middle one that looks like an error");
    await page.eval(toEnd);
    await frames();
    assert.equal(await page.eval(middleRow), between);
    await page.eval(`${errorButton("Next error line")}.click()`);
    await waitFor(`${reached} === 1198`, "the line after the middle one that looks like an error");
    await page.eval(`document.querySelector(".viewer").style.maxHeight = ""`);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await frames();
    assert.equal(await page.eval(`document.querySelector("details.shapes-card")`), null, "at desktop size the matches are folded");
  }
  // 5a. The log's bundle, built in the tab and downloaded.
  const firstBundle = await makeBundle({ jobId: JOB, name: "test (node 22)", runId: 7002, expected, total });
  await snap("log");
  await look("log");
  await focusRings("log");
  // Without reduced motion the log page does not move: the pointer over its
  // lines, its bundle and its source transforms nothing, and nothing runs on.
  await setTheme("light", "no-preference");
  for (const selector of [".viewer", ".bundle-card", 'section[aria-labelledby="source-h"]']) {
    const at = await page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + Math.min(r.height / 2, 200)]; })()`);
    await mouse(at[0], at[1]);
    await frames();
  }
  await settle("the log page", 1500);
  assert.deepEqual(
    await page.eval(`[...document.querySelectorAll("main *")].filter((e) => !e.matches(".btn") && getComputedStyle(e).transform !== "none").map((e) => e.tagName.toLowerCase() + "." + e.className).slice(0, 5)`),
    [],
    "something on the log page is moved",
  );
  await mouse(5, 5);
  await setTheme("light");
  // The last lines, with their markers, as they are on screen.
  for (const theme of THEMES) {
    for (const size of SIZES) {
      await setTheme(theme);
      await page.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: size.deviceScaleFactor, mobile: size.mobile });
      // From the top, with nothing focused, so that the jump is this one's.
      await page.eval(`document.activeElement?.blur(); document.querySelector(".viewer").scrollTop = 0; window.scrollTo(0, 0)`);
      await frames();
      await page.eval(`[...document.querySelectorAll(".shapes .jump")].find((b) => b.textContent === "line ${total.toLocaleString("en")}").click()`);
      await waitFor(`document.activeElement?.dataset?.n === "${total}"`, "the last line, focused");
      await frames();
      // The jump shows the line within the lines region, on screen, with
      // its focus ring.
      const placed = await page.eval(`(() => {
        const v = document.querySelector(".viewer").getBoundingClientRect(), r = document.activeElement.getBoundingClientRect();
        return { inside: r.top >= v.top - 1 && r.bottom <= v.bottom + 1, onScreen: r.top >= 0 && r.bottom <= innerHeight, ring: getComputedStyle(document.activeElement).outlineStyle !== "none" };
      })()`);
      assert.deepEqual(placed, { inside: true, onScreen: true, ring: true }, `${theme} ${size.name}: the jumped-to line`);
      await screen(`log-lines-${theme}-${size.name}`);
    }
  }
  await setTheme("light");
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await frames();

  // 5b. Leaving for another page and coming Back. A page that Chrome keeps
  // for Back (the back/forward cache) keeps its memory, so the log page
  // drops the log as it is put away: coming Back must not show the log
  // again, whether Chrome restores the page or loads it anew.
  await page.eval(`addEventListener("pageshow", (e) => { if (e.persisted) window.__aftergreenRestored = true; })`);
  await page.send("Page.navigate", { url: "data:text/html,<title>elsewhere</title>elsewhere" });
  await waitFor(`document.title === "elsewhere"`, "another page");
  await page.eval("history.back()");
  await waitFor(
    `location.hash.endsWith("/log/receive") && (document.querySelector(".viewer .row") !== null || document.body.innerText.includes("A log's text is kept only on the page that received it"))`,
    "the log page, after Back",
  );
  const back = await page.eval(`({ restored: window.__aftergreenRestored === true, rows: document.querySelectorAll(".viewer .row").length })`);
  assert.equal(back.rows, 0, `after Back the page (${back.restored ? "restored from the back/forward cache" : "loaded again"}) showed the log again`);

  // 6. A reload: the log was kept nowhere, and the page says so.
  await page.send("Page.reload");
  // The message shows at once; the receipt, once the investigation has loaded.
  await waitFor(
    `document.body.innerText.includes("A log's text is kept only on the page that received it") && document.body.innerText.includes("The text was not kept.")`,
    "the not-kept page and its receipt",
  );
  assert.match(await page.eval("document.body.innerText"), new RegExp(`Last received by the server .*SHA-256 ${expected.sha256}\\. The text was not kept\\.`));
  assert.equal(await page.eval(`document.querySelectorAll(".viewer .row").length`), 0);
  await snap("log-not-kept");
  await look("log-not-kept");
  await page.send("Page.navigate", { url: `${ORIGIN}/#account` });
  await waitFor(`document.querySelector("#display-name") !== null`, "the profile");
  await snap("profile");
  await look("profile");

  // What the stand-in saw: three authorizations, each token revoked.
  const after = await (await fetch(`${ORIGIN}/__e2e/state`)).json();
  const repo = "api.github.com/repos/example-org/example-repo/actions";
  const exchange = ["POST github.com/login/oauth/access_token", "GET api.github.com/user"];
  const revoke = "DELETE api.github.com/applications/Iv23liE2eTestOnly000/token";
  assert.deepEqual(after.requests, [
    ...exchange,
    revoke,
    ...exchange,
    `GET ${repo}/runs/7002`,
    `GET ${repo}/runs/7002/attempts/1/jobs`,
    revoke,
    ...exchange,
    `GET ${repo}/runs/7002/attempts/1`,
    `GET ${repo}/jobs/${JOB}/logs`,
    // Revoked before the download, which needs no token.
    revoke,
    "GET productionresultssa7.blob.core.windows.net/(signed path)",
  ]);
  assert.equal(after.issued, 3);
  assert.equal(after.revoked, 3);
  assert.equal(after.live, 0);
  assert.equal(after.leakedToLogHost, 0);
  assert.deepEqual(exceptions, []);
  assert.deepEqual(consoleText, []);
  // Chrome's own note of each refused request: the log's POST after the
  // reload, which nothing was waiting for, and after Back too when Chrome
  // loaded the page anew.
  const refused = `Failed to load resource: the server responded with a status of 409 (Conflict) ${ORIGIN}/api/investigations/${id}/jobs/${JOB}/log`;
  assert.deepEqual(networkLog, back.restored ? [refused] : [refused, refused]);
  // No refresh token was ever sent back to GitHub: the Worker never keeps one.
  assert.equal(after.refreshIssued, 3);
  assert.equal(after.refreshSent, 0);

  // 7. A page that leaves mid-read: once the server has asked for the slow
  // job's log link, holding the read's token, the page goes to about:blank,
  // which ends its request. The read is one task the runtime is asked to
  // finish (src/provider.ts, withToken), so the token must still be
  // revoked. This shows the outcome under wrangler dev only: there the read
  // also went on with waitUntil disabled (checked once by hand, 2026-12-07),
  // so it does not show what Cloudflare would cancel.
  const stand = async () => (await fetch(`${ORIGIN}/__e2e/state`)).json();
  await page.send("Page.navigate", { url: `${ORIGIN}/#investigations/${id}` });
  await waitFor(`document.querySelector("#job-${SLOW_JOB}") !== null`, "the investigation, again");
  await click(`#job-${SLOW_JOB}`);
  await waitFor(`document.querySelector('a[href="/api/investigations/${id}/jobs/${SLOW_JOB}/log/authorize"]') !== null`, "the slow job's log start");
  await click(`a[href="/api/investigations/${id}/jobs/${SLOW_JOB}/log/authorize"]`);
  const asked = `GET ${repo}/jobs/${SLOW_JOB}/logs`;
  let waited = 0;
  while ((await stand()).requests.at(-1) !== asked) {
    assert.ok((waited += 50) < 15_000, "the server never asked for the slow job's log link");
    await sleep(50);
  }
  const stillHeld = await stand();
  assert.equal(stillHeld.live, 1, "the slow read's token is not live while its link is awaited");
  await page.send("Page.navigate", { url: "about:blank" });
  const leftAt = Date.now();
  let left;
  for (let i = 0; ; i++) {
    left = await stand();
    if (left.revoked === 4) break;
    assert.ok(i < 300, `the slow read's token was not revoked after the page left (${left.live} live)`);
    await sleep(100);
  }
  const revokedAfter = Date.now() - leftAt;
  assert.equal(left.issued, 4);
  assert.equal(left.live, 0);
  assert.equal(left.refreshSent, 0);
  assert.deepEqual(left.requests.slice(after.requests.length, after.requests.length + 5), [...exchange, `GET ${repo}/runs/7002/attempts/1`, asked, revoke]);

  // 8. A real-log-shaped log: a second run, read; its one failed job, chosen
  // for it because GitHub listed every job; the log, shown as received with
  // its invented secrets; and its bundle, which holds none of them.
  await page.send("Page.navigate", { url: `${ORIGIN}/#investigations` });
  await waitFor(`document.querySelector("#inv-title") !== null && document.querySelectorAll(".items .item").length === 1`, "the investigations page");
  await typeInto("#inv-title", "Navigate without a reload");
  await typeInto("#inv-run", SHAPED_RUN_URL);
  await click('form button[type="submit"]');
  await waitFor(`/^#investigations\\/[A-Za-z0-9_-]{22}$/.test(location.hash) && document.querySelector("main h1")?.textContent === "Navigate without a reload"`, "the second saved investigation");
  const shapedId = (await page.eval("location.hash")).split("/")[1];
  await waitFor(`document.querySelector('a[href="/api/investigations/${shapedId}/run/authorize"]') !== null`, "the second run read's start");
  await click(`a[href="/api/investigations/${shapedId}/run/authorize"]`);
  await waitFor(`document.querySelector('a[href="/api/investigations/${shapedId}/jobs/${SHAPED_JOB}/log/authorize"]') !== null`, "the shaped job's log start");
  // The investigation's read after the log fails, once: the bundle's card
  // says so and offers to read it again, which needs no new authorization.
  const notesBefore = networkLog.length;
  failOnce = `/api/investigations/${shapedId}`;
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "https://*", requestStage: "Request" }, { urlPattern: `${ORIGIN}${failOnce}`, requestStage: "Request" }] });
  await click(`a[href="/api/investigations/${shapedId}/jobs/${SHAPED_JOB}/log/authorize"]`);
  await waitFor(`location.hash === "#investigations/${shapedId}/jobs/${SHAPED_JOB}/log/receive" && document.querySelectorAll(".viewer .row").length > 0`, "the shaped log", 30_000);
  await waitFor(`document.body.innerText.includes("they match")`, "the tab's SHA-256 of the shaped log");
  await waitFor(`document.querySelector(".bundle-card .problem")?.textContent.startsWith("The investigation could not be read") === true`, "the failed investigation read");
  assert.equal(failOnce, null, "the investigation's read was not the request failed");
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "https://*", requestStage: "Request" }] });
  const cardButtons = `[...document.querySelectorAll(".bundle-card button")].map((b) => b.textContent.trim())`;
  assert.deepEqual(await page.eval(cardButtons), ["Read the investigation again"]);
  await page.eval(`[...document.querySelectorAll(".bundle-card button")].find((b) => b.textContent.trim() === "Read the investigation again").click()`);
  await waitFor(`${cardButtons}.includes("Build the bundle")`, "the bundle's button after the investigation was read again");
  assert.equal(await page.eval(`document.querySelector(".bundle-card .problem") === null`), true, "the investigation's problem is still shown");
  assert.equal(await page.eval(`document.activeElement?.id ?? null`), "bundle-h", "focus did not move to the bundle's heading");
  const notes = networkLog.slice(notesBefore);
  assert.ok(notes.length <= 1 && notes.every((n) => n.includes(`${ORIGIN}/api/investigations/${shapedId}`)), `network notes: ${JSON.stringify(notes)}`);
  const shapedExpected = (await stand()).logs.find((l) => l.jobId === SHAPED_JOB);
  assert.ok(shapedExpected && shapedExpected.bytes > 180_000, "the stand-in has no shaped log");
  const shapedTotal = 1930;
  assert.equal(await page.eval(`document.querySelector(".range").textContent.trim()`), `Lines 1 to 1,000 of ${shapedTotal.toLocaleString("en")}`);
  // The text shown is raw, as received: the secrets are in it.
  const rawShown = await page.eval(`document.querySelector(".viewer").innerText`);
  assert.ok(SENTINELS.filter((s) => rawShown.includes(s)).length >= 2, "the shaped log's first lines hold no secret");
  const shaped = await makeBundle({ jobId: SHAPED_JOB, name: "test (chromium)", runId: 7003, expected: shapedExpected, total: shapedTotal });
  const shapedFile = Buffer.from(shaped.bytes).toString("utf8");
  for (const secret of SENTINELS) {
    assert.ok(!shapedFile.includes(secret), "the shaped log's bundle file holds a secret");
    assert.ok(!shaped.text.includes(secret), "the shaped log's bundle, as shown, holds a secret");
  }
  for (const m of MARKERS) assert.equal(shaped.src.lines.filter((l) => l.text.includes(m)).length, 1, `the bundle does not include ${JSON.stringify(m)} once`);
  // The secrets beside the failure are in included lines, each replaced
  // in place: redaction, not selection, keeps them out.
  for (const r of REPLACED) assert.ok(shaped.src.lines.some((l) => l.text.includes(r)), `no included line holds ${r}`);
  await snap("log-shaped");
  await look("log-shaped");
  const final = await stand();
  assert.equal(final.issued, 6);
  assert.equal(final.revoked, 6);
  assert.equal(final.live, 0);
  assert.equal(final.leakedToLogHost, 0);
  assert.equal(final.refreshSent, 0);
  assert.deepEqual(final.requests.slice(left.requests.length), [
    ...exchange,
    `GET ${repo}/runs/7003`,
    `GET ${repo}/runs/7003/attempts/1/jobs`,
    revoke,
    ...exchange,
    `GET ${repo}/runs/7003/attempts/1`,
    `GET ${repo}/jobs/${SHAPED_JOB}/logs`,
    revoke,
    "GET productionresultssa7.blob.core.windows.net/(signed path)",
  ]);
  assert.deepEqual(exceptions, []);
  assert.deepEqual(consoleText, []);
  // The bundles went only where they were asked to.
  assert.deepEqual(downloaded.map((d) => [d.name, d.state, d.url.startsWith(`blob:${ORIGIN}/`)]), [
    [firstBundle.file, "completed", true],
    [shaped.file, "completed", true],
  ]);

  // No secret where it must not be. The codes go through the browser in
  // GitHub's callback address, as OAuth requires, and the verifiers only in
  // the HttpOnly cookies.
  assert.ok(final.never.length >= 14);
  const inBrowser = [...requested, ...headers.flat(), ...bodies, ...pages.flatMap((p) => [p.html, p.href]), ...consoleText, ...networkLog].join("\n");
  const wranglerText = output.join("");
  for (const s of final.never) {
    assert.ok(!inBrowser.includes(s), "a token or signed address reached the browser");
    assert.ok(!wranglerText.includes(s), "a token or signed address is in wrangler's output");
  }
  const notCookies = [...requested, ...headers.flat().filter((h) => !/^set-cookie:/i.test(h)), ...bodies, ...pages.flatMap((p) => [p.html, p.href]), ...consoleText].join("\n");
  for (const v of final.verifiers) assert.ok(!notCookies.includes(v) && !wranglerText.includes(v), "a PKCE verifier outside its cookie");
  assert.deepEqual(holding(persist, [...final.never, ...final.verifiers, ...final.codes]), [], "a secret in the database's files");
  assert.deepEqual(holding(persist, LOG_TEXTS), [], "log text in the database's files");
  const codesInWrangler = final.codes.filter((c) => wranglerText.includes(c)).length;

  // Chrome closes itself, writing its profile; no log text is in it.
  const closed = await browser.close();
  assert.equal(closed, true, "Chrome did not close itself, so its profile may not have been written out");
  const inProfile = holding(browser.profile, LOG_TEXTS);
  assert.deepEqual(inProfile, [], "log text in Chrome's profile");

  const lowest = Math.min(...audits.map((a) => a.checked));
  const gaps = audits.filter((a) => a.gap !== null).map((a) => a.gap);
  const viewers = audits.filter((a) => a.viewerHeight !== null).map((a) => `${a.size} ${a.viewerHeight}px`);
  t.diagnostic(`layout: narrowest term-to-description space ${Math.min(...gaps)}px; the log's lines region ${[...new Set(viewers)].join(", ")}`);
  const tops = audits.filter((a) => a.name.startsWith("log") && a.viewerTop !== null && a.theme === "light").map((a) => `${a.name} ${a.size} ${a.viewerTop}px down (window ${a.innerHeight}px)`);
  t.diagnostic(`the log's lines start: ${tops.join(", ")}; with times shown, room for ${Object.entries(timesRoom).map(([k, v]) => `${v} characters (${k})`).join(", ")}`);
  t.diagnostic(`flow: sign-in, save, run read, choose job ${JOB}, log ${expected.bytes} bytes sha256 ${expected.sha256.slice(0, 12)}…, Back after leaving not shown (${back.restored ? "restored from the back/forward cache" : "loaded again"}), reload not kept`);
  t.diagnostic(`bundles built in the tab (click to download link, in headless Chrome): ${firstBundle.src.line_count} lines in ${firstBundle.ms} ms; the shaped log's ${shaped.src.line_count} lines (${shapedExpected.bytes} bytes) in ${shaped.ms} ms, ${shaped.src.lines.length} included, ${shaped.src.redactions} redacted in place, ${shaped.bytes.byteLength}-byte file`);
  t.diagnostic(`welcome motion: at rest after ${restMs} ms; under the pointer, folded and leaning, at rest after ${pointerMs} ms; the scroll folds it at 80 px and unfolds it within 40 px, at rest at ${folds.join(", ")} for 60, 110, 60 and 0 px (desktop), and ${phoneFolds.join(", ")} for 110 and 60 px past wholly on screen (phone)`);
  t.diagnostic(`GitHub stand-in: ${final.requests.length} requests, ${final.issued} tokens issued, ${final.revoked} revoked, ${final.live} live; refresh tokens sent back: ${final.refreshSent}`);
  t.diagnostic(`a page that left mid-read: its token was revoked ${(revokedAfter / 1000).toFixed(1)} s after it left`);
  t.diagnostic(`looked for ${final.never.length} secrets in ${requested.length} requested addresses, ${headers.length} header sets, ${bodies.length} API bodies, ${pages.length} pages, wrangler output, the database; codes in wrangler's output: ${codesInWrangler}`);
  t.diagnostic(`audits: ${audits.length} (pages x themes x sizes), at least ${lowest} text elements each; Chrome closed itself: ${closed}`);
});
