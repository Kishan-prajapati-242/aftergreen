import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A static guard over the prototype's source: no browser storage, no
// network, no way to render text as HTML, no console output, and no
// evaluator files or live evidence. Live evidence is caught by its shape, a
// path into imports/live or the long numbers and hex digests that run IDs,
// job IDs and hashes have, so this file names no live identifier. Tests and
// the generated demo views, whose synthetic digests Go builds and checks, are
// not scanned.
const root = fileURLToPath(new URL("..", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "views" ? [] : files(p);
    return /\.(ts|svelte|js|css|html)$/.test(name) && !name.endsWith(".test.ts") ? [p] : [];
  });
}

const forbidden: [string, RegExp][] = [
  ["browser storage", /localStorage|sessionStorage|indexedDB|document\.cookie|caches\./],
  ["network", /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.connection|new Image\b|window\.open|BroadcastChannel|serviceWorker|SharedWorker|new Worker|postMessage|importScripts/],
  ["navigation that could carry content", /location\.(href|assign|replace|search)|location\s*=|document\.domain/],
  ["HTML rendering", /\{@html|innerHTML|outerHTML|insertAdjacentHTML|document\.write/],
  ["code from strings", /\beval\s*\(|new Function\b/],
  ["console output", /\bconsole\./],
  ["history with content", /history\.(push|replace)State/],
  ["evaluator files", /queries\.json|report\.json|eval\/retrieval/],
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
