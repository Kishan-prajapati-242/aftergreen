// Asking a new question in the tab. Three files, bounded as
// aftergreen-retrieve bounds them, and a question go to the Go retriever,
// compiled to WebAssembly (retriever.ts). It checks the files and that they
// belong together, then ranks their passages. What comes back is a view, read
// through the same shape check as any other, or a fixed refusal that repeats
// none of the files' text and not the question.
import { parseViewText, SCHEMA_V1, type View } from "./view.ts";

export const ROLES = ["failed", "baseline", "supplement"] as const;
export type Role = (typeof ROLES)[number];

// aftergreen-retrieve's limits: 128 KiB for the failed bundle and for the
// baseline, 2 MiB for the supplement. One byte more is read, so that a longer
// file is refused as too large by its own validator, as the command refuses
// it, without reading the rest.
export const LIMITS: Record<Role, number> = { failed: 131072, baseline: 131072, supplement: 2 << 20 };
export const MAX_QUESTION_BYTES = 512;

export const ROLE_LABELS: Record<Role, string> = {
  failed: "Failed job bundle (v1)",
  baseline: "Baseline success artifact",
  supplement: "Source context supplement",
};

// The module's one function: three inputs, the question's UTF-8 bytes and the
// contract version's (without it, v0) in; a view's bytes or a refusal summary
// (JSON text) out.
export type Retrieve = (
  failed: Uint8Array,
  baseline: Uint8Array,
  supplement: Uint8Array,
  question: Uint8Array,
  schema?: Uint8Array,
) => { view?: Uint8Array; refusal?: string };

export interface Bounded {
  bytes: Uint8Array;
  // The file is longer than its limit: it will be refused when ranked.
  over: boolean;
}

export async function readBounded(file: { size: number; slice(start: number, end: number): Blob }, role: Role): Promise<Bounded> {
  const bytes = new Uint8Array(await file.slice(0, LIMITS[role] + 1).arrayBuffer());
  return { bytes, over: file.size > LIMITS[role] };
}

export function questionBytes(q: string): number {
  return new TextEncoder().encode(q).length;
}

// Fixed messages for every refusal code retrieve.Build and cmd/aftergreen-wasm
// can give (ask.test.ts checks the Go sources for new ones), and for the
// page's own.
export const REFUSALS: Record<string, string> = {
  inputs_swapped: "The failed bundle and the baseline look swapped. Choose each file in its own place.",
  failed_is_success_artifact: "The file chosen as the failed bundle is a success artifact.",
  failed_invalid: "The failed bundle is not a valid bundle v1.",
  baseline_is_bundle: "The file chosen as the baseline is a failed-job bundle, not a success artifact.",
  baseline_invalid: "The baseline is not a valid success artifact.",
  reference_mismatch: "The baseline was not captured for this failed job.",
  job_id_repeated: "The two files name one job in two runs.",
  repository_name_unusable: "The failed bundle names a repository that cannot be used to check the supplement.",
  supplement_rejected: "The supplement does not check against these two files.",
  question_invalid:
    "The question has no word to rank by, holds a control character such as a tab, or is too long. Words are runs of two or more letters or digits; a question holds at most 512 bytes and 64 distinct words.",
  k_invalid: "The number of cards asked for is out of range.",
  view_too_large: "The view would be over 4 MiB.",
  build_failed: "The view could not be built.",
  // The page's own.
  missing: "Choose all three files first, or the synthetic example.",
  no_question: "Type a question first.",
  unreadable: "A file could not be read.",
  example_unavailable: "The synthetic example could not be loaded. Reloading the page may help.",
  unavailable: "The retriever could not be loaded in this browser. Reloading the page may help; it forgets the files and the question.",
  view_unreadable: "The retriever's view did not pass this page's shape check.",
};

export type Refused = { ok: false; code: string; details: string[] };
export type Asked = { ok: true; view: View; bytes: Uint8Array } | Refused;

// Codes and contract field names only: anything else in a refusal is dropped.
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function refusal(code: string, details: string[] = []): Refused {
  return { ok: false, code: code in REFUSALS ? code : "build_failed", details: details.filter((d) => CODE.test(d)).slice(0, 12) };
}

// What the page refuses before it loads or calls the retriever: a file not
// chosen, no question, and a question the command would refuse for its
// length or its encoding. A text with a lone surrogate has no UTF-8 form; the
// command refuses ill-formed UTF-8, and the browser would otherwise replace
// it. Longer questions never reach the module's memory.
export function precheck(files: Partial<Record<Role, Uint8Array>>, question: string): Refused | null {
  if (ROLES.some((r) => !files[r])) return refusal("missing");
  if (!question.trim()) return refusal("no_question");
  if (/\p{Cs}/u.test(question) || questionBytes(question) > MAX_QUESTION_BYTES) return refusal("question_invalid");
  return null;
}

// rank asks for a view of one contract version, v1 unless told otherwise
// (the page always asks for v1), and refuses a view of any other version.
export function rank(retrieve: Retrieve, files: Partial<Record<Role, Uint8Array>>, question: string, schema: string = SCHEMA_V1): Asked {
  const early = precheck(files, question);
  if (early) return early;
  const [f, b, s] = ROLES.map((r) => files[r]!);
  let out: ReturnType<Retrieve>;
  try {
    out = retrieve(f, b, s, new TextEncoder().encode(question), new TextEncoder().encode(schema));
  } catch {
    return refusal("build_failed");
  }
  if (out?.view instanceof Uint8Array) {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(out.view);
    } catch {
      return refusal("view_unreadable");
    }
    const r = parseViewText(text, out.view.byteLength);
    return r.ok && r.view.schema === schema ? { ok: true, view: r.view, bytes: out.view } : refusal("view_unreadable");
  }
  let summary: { code?: unknown; validator_code?: unknown; supplement_code?: unknown; fields?: unknown } = {};
  try {
    summary = JSON.parse(typeof out?.refusal === "string" ? out.refusal : "{}");
  } catch {
    return refusal("build_failed");
  }
  const code = typeof summary.code === "string" && CODE.test(summary.code) ? summary.code : "build_failed";
  const details = [summary.validator_code, summary.supplement_code, ...(Array.isArray(summary.fields) ? summary.fields : [])].filter((d): d is string => typeof d === "string");
  return refusal(code, details);
}
