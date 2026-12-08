// Evidence bundle contract v2 validator (contracts/bundle-v2.md): v1, with
// what a read made through Aftergreen's hosted site needs to say truthfully.
// Run, attempt and job metadata, and a job log's download link, may have been
// requested with a GitHub App user access token, and a present source says
// whether the producer received its bytes itself or from a server that
// relayed them. This module reuses v1's run, redaction and cross-checks
// (./bundle-v1.ts) and holds what differs, as contracts/go/bundle/validate_v2.go
// does. No dependencies; runs on the type stripping of Node 22.18 or later.

import {
  ContractError,
  LINE_MEMBERS,
  MAX_INPUT_BYTES,
  MAX_LINE_BYTES,
  MAX_LINES_PER_SOURCE,
  MAX_OMITTED_PER_SOURCE,
  MAX_SOURCES,
  OMITTED_MEMBERS,
  RE_CASE_ID,
  RE_DIGEST,
  RE_ID,
  RE_SHA,
  RE_WORKFLOW_PATH,
  REQUIRED_KINDS,
  decodeUtf8,
  evidenceDigestFor,
  findEvaluatorField,
  lastSegment,
  object,
  parseStrict,
  schemaErr,
  utf8Length,
  validRelativePath,
} from "./bundle.ts";
import type { JsonValue, ValidationResult } from "./bundle.ts";
import {
  BUNDLE_MEMBERS_V1,
  COLLECTION_MEMBERS_V1,
  EVIDENCE_MEMBERS_V1,
  MISSING_REASONS_V1,
  OMITTED_REASONS_V1,
  checkRedaction,
  checkRunV1,
  crossCheckV1,
  date,
  hasControlV1,
} from "./bundle-v1.ts";
import type { BundleDocV1, SourceDocV1 } from "./bundle-v1.ts";

export const SCHEMA_VERSION_V2 = "aftergreen.bundle.v2";
const DIGEST_TAG_V2 = "aftergreen.bundle.evidence.v2\n";

const SOURCE_MEMBERS_V2 = ["id", "kind", "run_role", "status", "path", "revision", "missing_reason", "extent",
  "received_bytes", "received_sha256", "authentication", "transfer", "line_count", "redactions", "lines", "omitted"];
const PRESENT_ONLY_V2 = ["extent", "received_bytes", "received_sha256", "authentication", "transfer", "line_count", "redactions", "lines", "omitted"];

/** Validates raw bytes against contract v2 and reports the first failing check. */
export async function validateBundleV2(raw: Uint8Array): Promise<ValidationResult> {
  let root: JsonValue;
  let bundle: BundleDocV1;
  try {
    if (raw.length > MAX_INPUT_BYTES) {
      throw new ContractError("input_too_large", "", `input is ${raw.length} bytes; the limit is ${MAX_INPUT_BYTES}`);
    }
    root = parseStrict(decodeUtf8(raw));
    findEvaluatorField(root, "");
    bundle = checkBundleV2(root);
    // The cross-checks are v1's: required sources, the workflow path,
    // redaction of collected evidence, line maps and spans.
    crossCheckV1(bundle);
  } catch (e) {
    if (e instanceof ContractError) return { ok: false, code: e.code, pointer: e.pointer, detail: e.message };
    throw e;
  }
  const digest = await evidenceDigestFor(root, DIGEST_TAG_V2, EVIDENCE_MEMBERS_V1);
  if (digest !== bundle.digest) {
    return { ok: false, code: "digest_mismatch", pointer: "/evidence_sha256", detail: `recomputed evidence digest is ${digest}` };
  }
  return { ok: true, evidenceSha256: digest };
}

// v1's bundle check with v2's schema, its metadata authentication and its
// sources.
function checkBundleV2(root: JsonValue): BundleDocV1 {
  const o = object(root, "", BUNDLE_MEMBERS_V1, BUNDLE_MEMBERS_V1);
  o.enum("schema", SCHEMA_VERSION_V2);
  o.match("case_id", RE_CASE_ID);
  const evidenceClass = o.enum("evidence_class", "collected_public", "simulated");
  o.timestamp("created_at");
  const col = o.child("collection", COLLECTION_MEMBERS_V1, COLLECTION_MEMBERS_V1);
  col.match("tool", RE_ID);
  date(col, "api_version");
  col.enum("metadata_authentication", "none", "github_app_user");
  const redactionStatus = checkRedaction(o);

  const runValues = o.array("runs");
  if (runValues.length !== 1) throw schemaErr(o.at("runs"), `expected exactly 1 run, found ${runValues.length}`);
  const run = checkRunV1(runValues[0], `${o.at("runs")}/0`);

  const sourceValues = o.array("sources");
  if (sourceValues.length > MAX_SOURCES) {
    throw new ContractError("too_many_sources", o.at("sources"), `${sourceValues.length} sources; the limit is ${MAX_SOURCES}`);
  }
  const sources = sourceValues.map((v, i) => checkSourceV2(v, `${o.at("sources")}/${i}`));
  for (let i = 1; i < sources.length; i++) {
    if (sources[i - 1].id >= sources[i].id) throw schemaErr(`${sources[i].ptr}/id`, "source ids must be strictly ascending");
  }
  const digest = o.match("evidence_sha256", RE_DIGEST);
  return { run, sources, evidenceClass, redactionStatus, digest };
}

// v1's source check with v2's authentication values and its transfer
// member, which is checked right after authentication.
function checkSourceV2(v: JsonValue, ptr: string): SourceDocV1 {
  const o = object(v, ptr, SOURCE_MEMBERS_V2, ["id", "kind", "run_role", "status"]);
  const s: SourceDocV1 = { ptr, id: "", kind: "", runRole: "", present: false, path: "", lineCount: 0, lines: [], omitted: [], pathGiven: false };
  s.id = o.match("id", RE_ID);
  s.kind = o.enum("kind", ...REQUIRED_KINDS);
  s.runRole = o.enum("run_role", "failed");
  s.present = o.enum("status", "present", "missing") === "present";

  if (s.kind === "job_log") {
    for (const name of ["path", "revision"]) {
      if (o.has(name)) throw schemaErr(o.at(name), `${name} is not allowed for a job_log source`);
    }
  } else {
    if (s.present || o.has("path")) {
      s.path = o.str("path");
      s.pathGiven = true;
      let ok = validRelativePath(s.path);
      if (s.kind === "workflow_file") ok = ok && RE_WORKFLOW_PATH.test(s.path);
      else if (s.kind === "manifest") ok = ok && lastSegment(s.path) === "package.json";
      else if (s.kind === "lockfile") ok = ok && lastSegment(s.path) === "package-lock.json";
      if (!ok) throw schemaErr(o.at("path"), `${JSON.stringify(s.path)} is not a valid ${s.kind} path`);
    }
    if (s.present) o.match("revision", RE_SHA);
    else if (o.has("revision")) throw schemaErr(o.at("revision"), "revision is not allowed for a missing source");
  }

  if (!s.present) {
    o.enum("missing_reason", ...MISSING_REASONS_V1);
    for (const name of PRESENT_ONLY_V2) {
      if (o.has(name)) throw schemaErr(o.at(name), `${name} is not allowed for a missing source`);
    }
    return s;
  }

  if (o.has("missing_reason")) throw schemaErr(o.at("missing_reason"), "missing_reason is not allowed for a present source");
  o.enum("extent", "complete", "prefix", "partial");
  o.integer("received_bytes", 0);
  o.match("received_sha256", RE_DIGEST);
  o.enum("authentication", "none", "gh_cli", "github_app_user");
  o.enum("transfer", "direct", "relayed");
  s.lineCount = o.integer("line_count", 0);
  o.integer("redactions", 0);
  const lines = o.array("lines");
  if (lines.length > MAX_LINES_PER_SOURCE) {
    throw new ContractError("too_many_lines", o.at("lines"), `${lines.length} lines; the limit is ${MAX_LINES_PER_SOURCE}`);
  }
  lines.forEach((lv, i) => {
    const ln = object(lv, `${o.at("lines")}/${i}`, LINE_MEMBERS, LINE_MEMBERS);
    const n = ln.integer("n", 0);
    const text = ln.str("text");
    const bytes = utf8Length(text);
    if (bytes > MAX_LINE_BYTES) {
      throw new ContractError("line_too_long", ln.at("text"), `line text is ${bytes} UTF-8 bytes; the limit is ${MAX_LINE_BYTES}`);
    }
    if (hasControlV1(text, true)) throw schemaErr(ln.at("text"), "line text contains a control character other than tab");
    s.lines.push(n);
  });
  const omitted = o.array("omitted");
  if (omitted.length > MAX_OMITTED_PER_SOURCE) {
    throw schemaErr(o.at("omitted"), `${omitted.length} omitted ranges; the limit is ${MAX_OMITTED_PER_SOURCE}`);
  }
  omitted.forEach((ov, i) => {
    const om = object(ov, `${o.at("omitted")}/${i}`, OMITTED_MEMBERS, OMITTED_MEMBERS);
    const start = om.integer("start", 0);
    const end = om.integer("end", 0);
    const reason = om.enum("reason", ...OMITTED_REASONS_V1);
    s.omitted.push({ start, end, reason });
  });
  return s;
}
