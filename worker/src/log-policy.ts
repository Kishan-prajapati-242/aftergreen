// The job-log redirect rules, as the collector applies them
// (collector/github/policy.go and fetchLog in probe.go; docs/collector.md),
// and a download rule stricter than the collector's (readBounded, below).
//
// GitHub's job-log endpoint answers with a redirect to a short-lived signed
// address. That address is followed once, only to an exact allowed host,
// over HTTPS on the default port, with no user information, and with none
// of the API request's headers: the GitHub token is never sent to it. The
// address itself is a credential for one minute, so it is never stored,
// logged or sent to the browser; only its host is reported.
//
// The allowed hosts are productionresultssa<N>.blob.core.windows.net for N
// in 0-19, 30-49 and 100-199: the names GitHub publishes in
// GET https://api.github.com/meta, in domains.actions and in
// domains.actions_inbound.full_domains. The collector took them from the
// answer of 2026-11-08; the answer of 2026-12-07 lists the same ranges in
// both places. GitHub's runner documentation names only the wildcard
// *.blob.core.windows.net, which is not trusted here.
//
// Unlike the collector, a Worker cannot see the address a name resolves to,
// so it cannot refuse a private one; the exact host list is the boundary.

const RANGES: readonly (readonly [number, number])[] = [
  [0, 19],
  [30, 49],
  [100, 199],
];
const PREFIX = "productionresultssa";
const SUFFIX = ".blob.core.windows.net";
// The collector's bound on a Location header.
export const MAX_LOCATION = 8192;

export function allowedLogHost(host: string): boolean {
  if (!host.startsWith(PREFIX) || !host.endsWith(SUFFIX)) return false;
  const num = host.slice(PREFIX.length, host.length - SUFFIX.length);
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(num)) return false;
  const n = Number(num);
  return RANGES.some(([lo, hi]) => n >= lo && n <= hi);
}

export type RedirectCheck = { ok: true; url: URL; host: string } | { ok: false; reason: RedirectRefusal };
export type RedirectRefusal = "no-location" | "too-long" | "not-printable" | "not-absolute" | "not-https" | "user-info" | "port" | "host" | "holds-token";

// Checks the Location of the job-log redirect. A refusal names a fixed
// reason, never the address or any part of it.
export function checkLogRedirect(location: string | null, token: string): RedirectCheck {
  if (location === null || location === "") return { ok: false, reason: "no-location" };
  if (location.length > MAX_LOCATION) return { ok: false, reason: "too-long" };
  for (let i = 0; i < location.length; i++) {
    const c = location.charCodeAt(i);
    if (c <= 0x20 || c > 0x7e) return { ok: false, reason: "not-printable" };
  }
  // The token must not travel to the log host inside the address, in whole
  // or in a piece.
  if (holdsPiece(location, token)) return { ok: false, reason: "holds-token" };
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return { ok: false, reason: "not-absolute" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "not-https" };
  // The URL parser forgives forms that Go's url.Parse, which the collector
  // uses, does not: "https:host", backslashes for slashes, a default port
  // written out (which it drops), a percent-encoded host. So the address is
  // also read as written: "https://", then the authority, which must be the
  // host alone, as the parser reads it.
  if (!/^https:\/\//i.test(location) || location.includes("\\")) return { ok: false, reason: "not-absolute" };
  const authority = location.slice("https://".length).split(/[/?#]/, 1)[0];
  if (authority.includes("@") || url.username !== "" || url.password !== "") return { ok: false, reason: "user-info" };
  if (authority.startsWith("[")) return { ok: false, reason: "host" };
  if (authority.includes(":") || url.port !== "") return { ok: false, reason: "port" };
  const host = url.hostname.toLowerCase();
  if (authority.toLowerCase() !== host || !allowedLogHost(host)) return { ok: false, reason: "host" };
  return { ok: true, url, host };
}

// The collector's containsPiece check (collector/github/probe.go): whether
// text holds any 12-character piece of the token, ignoring case (a
// lower-cased token is still exposed). Pieces come only from the part after
// a known public prefix, so an address that merely holds "ghu_" is not taken
// for the token. A token shorter than one piece is looked for whole.
const PIECE = 12;
const TOKEN_PREFIXES = ["github_pat_", "gho_", "ghp_", "ghu_", "ghs_", "ghr_"];
function holdsPiece(text: string, token: string): boolean {
  const lowText = text.toLowerCase();
  let rest = token.toLowerCase();
  const prefix = TOKEN_PREFIXES.find((p) => rest.startsWith(p));
  if (prefix !== undefined) rest = rest.slice(prefix.length);
  if (rest.length === 0) return false;
  if (rest.length < PIECE) return lowText.includes(rest);
  for (let i = 0; i + PIECE <= rest.length; i++) if (lowText.includes(rest.slice(i, i + PIECE))) return true;
  return false;
}

export type Extent = "complete" | "prefix" | "partial";
export type ReceivedBody =
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; extent: Extent; declaredBytes: number | null }
  | { ok: false; reason: "transfer-failed" };

// Reads a download's body up to limit bytes, counting as it reads.
//  - complete: the body ended, and its length equals the length the host
//    declared, with no content encoding that would make the two differ.
//    This is stricter than the collector, which also takes a body that
//    ended cleanly without a declared length as complete (fetchLog in
//    collector/github/probe.go): the Worker cannot see the framing that
//    tells a clean end from a cut one;
//  - prefix: more than limit bytes came; the first limit are kept and the
//    rest is never read;
//  - partial: the transfer failed after some bytes, or it ended but its end
//    cannot be verified (no declared length, a different one, or an
//    encoding).
// A transfer that fails before any byte arrives gives no body.
export async function readBounded(response: Response, limit: number): Promise<ReceivedBody> {
  const declared = declaredLength(response.headers);
  const stream = response.body;
  if (!stream) return declared === 0 ? { ok: true, bytes: new Uint8Array(0), extent: "complete", declaredBytes: 0 } : { ok: true, bytes: new Uint8Array(0), extent: "partial", declaredBytes: declared };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let over = false;
  let failed = false;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      failed = true;
      break;
    }
    if (next.done) break;
    const room = limit - size;
    if (next.value.byteLength > room) {
      if (room > 0) chunks.push(next.value.subarray(0, room));
      size = limit;
      over = true;
      try {
        await reader.cancel();
      } catch {
        // The rest is not read either way.
      }
      break;
    }
    chunks.push(next.value);
    size += next.value.byteLength;
  }
  if (failed && size === 0) return { ok: false, reason: "transfer-failed" };
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  const encoding = (response.headers.get("Content-Encoding") ?? "identity").trim().toLowerCase();
  let extent: Extent;
  if (over) extent = "prefix";
  else if (failed) extent = "partial";
  else extent = declared !== null && declared === size && encoding === "identity" ? "complete" : "partial";
  return { ok: true, bytes, extent, declaredBytes: declared };
}

function declaredLength(headers: Headers): number | null {
  const v = headers.get("Content-Length");
  if (v === null || !/^[0-9]{1,15}$/.test(v)) return null;
  return Number(v);
}
