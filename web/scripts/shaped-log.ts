// shaped-log.ts: a made-up job log near the size and line count of the one
// received in a local trial (about 198 KB and 1,930 lines), for tests of
// the bundle producer: scripts/bundle-wasm.test.mjs, and the browser test's
// stand-in GitHub (worker/test/e2e/worker.ts). Every line is invented, from a
// fixed seed, so the bytes are the same each time. It is shaped like a
// Playwright test job (GitHub's timestamps and groups, package-install
// output, test lines with terminal colours) and holds what a producer must
// handle: a right-to-left override, carriage returns, bytes that are not
// UTF-8, lines over the bundle's line limit, a private-key block, invented
// secrets (assembled at run time, so this file holds no token-shaped
// literal), and no newline at the end. Each token shape is printed twice:
// early, where no rule selects it, and beside the failure line, where the
// selection includes it, so that only redaction keeps it out of a bundle.
// collector/logbundle/v2_test.go has a Go generator of the same shape. No
// Node or DOM API is used, so the Worker test can bundle it.

export const FAKE = {
  githubToken: "ghp_" + "Q7".repeat(18),
  npm: "npm_" + "N0".repeat(18),
  signedUrl:
    "https://productionresultssa7.blob.core.windows.net/actions-results/0000/job-logs.txt?rsct=text%2Fplain&se=2026-11-10T00%3A00%3A00Z&sig=" +
    "SIGSENTINEL" +
    "77%3D&sp=r",
  bearer: "BEARER" + "SENTINEL0123456789",
  keyBody: "MIIE" + "FAKEKEYSENTINEL" + "A".repeat(40),
};
// The distinctive parts of the secrets above: none may be in a bundle.
export const SENTINELS = ["Q7Q7Q7Q7Q7Q7", "N0N0N0N0N0N0", "SIGSENTINEL77", "BEARERSENTINEL0123456789", "FAKEKEYSENTINEL"];
// The markers that must replace the secrets beside the failure line, in
// lines the bundle includes.
export const REPLACED = ["[REDACTED:url-query]", "[REDACTED:npm-token]", "[REDACTED:github-token]", "Bearer [REDACTED:authorization]"];
// Lines the selection must include, as they read once cleaned.
export const MARKERS = ["##[error]Process completed with exit code 1.", "    Error: expect(received).toBe(expected) // Object.is equality", "    > 45 |   expect(count).toBe(2);"];

const ESC = String.fromCharCode(0x1b);
const RLO = String.fromCodePoint(0x202e); // RIGHT-TO-LEFT OVERRIDE
const CROSS = String.fromCodePoint(0x2718);
const TICK = String.fromCodePoint(0x2713);
const ANGLE = String.fromCodePoint(0x203a);
const RULE = String.fromCodePoint(0x2500);

// mulberry32: a small generator with a fixed sequence for a seed.
function random(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

export function shapedLog(seed = 1): Uint8Array {
  const int = random(seed);
  const lines: string[] = [];
  let clock = Date.UTC(2026, 11, 5, 14, 0, 0);
  const add = (text: string) => {
    clock += 1 + int(900);
    // GitHub's form: seven digits of a second.
    lines.push(`${new Date(clock).toISOString().slice(0, -1)}0000Z ${text}`);
  };
  const pad = (n: number) => String(n).padStart(3, "0");
  add("Current runner version: '2.330.0'");
  add("##[group]Runner Image");
  add("Image: ubuntu-24.04");
  add("##[endgroup]");
  add("##[group]Run actions/checkout@v4");
  add("with:");
  add("  repository: example-org/example-repo");
  add("  token: ***");
  add("##[endgroup]");
  add(`env: GITHUB_TOKEN=${FAKE.githubToken}`);
  add("##[group]Run npm ci");
  for (let i = 0; i < 40; i++) add(`npm http fetch GET 200 https://registry.npmjs.org/package-${pad(i)} ${20 + int(400)}ms (cache miss)`);
  add(`//registry.npmjs.org/:_authToken=${FAKE.npm}`);
  add("added 1203 packages, and audited 1204 packages in 45s");
  add("##[endgroup]");
  add("##[group]Run npx playwright install --with-deps");
  for (let i = 0; i < 1097; i++) {
    if (i % 3 === 0) add(`Get:${i + 1} http://archive.example.invalid/ubuntu noble/main amd64 libexample${i} amd64 1.${int(20)}.${int(10)} [${10 + int(900)} kB]`);
    else add(`Setting up libexample${i}:amd64 (1.${int(20)}.${int(10)}-1build${int(4)}) ...`);
  }
  add(`Downloading Chromium 140.0.7339.16 (playwright build v1187) from ${FAKE.signedUrl}`);
  add(`DEBUG pw:install => ${'{"k":"v","n":12345},'.repeat(120)}`); // over the line limit
  add("##[endgroup]");
  add("##[group]Run npm run test -- --project=chromium");
  add("Running 747 tests using 2 workers");
  for (let i = 1; i <= 747; i++) {
    if (i === 233) add(`  ${ESC}[31m${CROSS}${ESC}[39m  ${i} [chromium] ${ANGLE} tests/page/page-goto.spec.ts:45:3 ${ANGLE} should navigate ${RLO}without a reload (30.0s)`);
    else if (i % 97 === 0) add(`  ${ESC}[33m-${ESC}[39m  ${i} [chromium] ${ANGLE} tests/page/page-${pad(i)}.spec.ts:${10 + int(200)}:5 ${ANGLE} skipped on this platform`);
    else add(`  ${ESC}[32m${TICK}${ESC}[39m  ${i} [chromium] ${ANGLE} tests/page/page-${pad(i)}.spec.ts:${10 + int(200)}:5 ${ANGLE} case ${i} (${int(4)}.${int(10)}s)`);
  }
  add("-----BEGIN OPENSSH PRIVATE KEY-----");
  add(FAKE.keyBody);
  add(FAKE.keyBody);
  add("-----END OPENSSH PRIVATE KEY-----");
  add(`  1) [chromium] ${ANGLE} tests/page/page-goto.spec.ts:45:3 ${ANGLE} should navigate ${RLO}without a reload ${RULE.repeat(6)}`);
  add(MARKERS[1]);
  add("    Expected: 2");
  add("    Received: 3");
  add(`    Call log: GET /api with Authorization: Bearer ${FAKE.bearer}`);
  add("      43 |   await page.goto(server.EMPTY_PAGE);");
  add("      44 |   const count = await page.evaluate(() => window.loads);");
  add(MARKERS[2]);
  add("         |                 ^");
  add("        at /home/runner/work/example-repo/tests/page/page-goto.spec.ts:45:17");
  add(`    attachment #1: trace (application/zip) ${"x".repeat(2100)}`); // over the line limit
  add("  1 failed");
  add(`    [chromium] ${ANGLE} tests/page/page-goto.spec.ts:45:3 ${ANGLE} should navigate ${RLO}without a reload`);
  add("  7 skipped");
  add("  739 passed (5.2m)");
  add(`  Uploading the trace to ${FAKE.signedUrl}`);
  add(`  npm notice //registry.npmjs.org/:_authToken=${FAKE.npm}`);
  add(`  GITHUB_TOKEN=${FAKE.githubToken}`);
  add(MARKERS[0]);
  add("Post job cleanup.");
  add("Cleaning up orphan processes");

  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  lines.forEach((line, i) => {
    let end = "\n";
    if (i === lines.length - 1) end = ""; // the last line ends without a newline
    else if (i % 41 === 7) end = "\r\n";
    parts.push(encoder.encode(line + end));
    // A line that is not UTF-8.
    if (i === 30) parts.push(new Uint8Array([0xff, 0xfe, ...encoder.encode(" not UTF-8\n")]));
  });
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
