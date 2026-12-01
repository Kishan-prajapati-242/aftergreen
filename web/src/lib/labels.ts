// Plain words for the contract's codes, kept in one place.
import type { Card, Edge, SourceRow } from "./view.ts";

export function sideLabel(side: "failed" | "baseline"): string {
  return side === "failed" ? "Failed run" : "Baseline";
}

export function sourceLabel(c: Pick<Card, "input" | "source">): string {
  if (c.input !== "source_context") return "job log";
  return { workflow: "workflow file", manifest: "package.json entry", lockfile: "package-lock.json entry" }[c.source] ?? c.source;
}

export function rowLabel(r: SourceRow): string {
  const what = r.input === "source_context" ? { workflow: "workflow", manifest: "manifest", lockfile: "lockfile" }[r.source] ?? r.source : "job log";
  return `${sideLabel(r.side)} ${what}`;
}

const REASONS: Record<string, string> = {
  outside_selected_span: "outside the selected span",
  redacted: "withheld by redaction",
  line_too_long: "too long to keep",
  line_limit: "over the line budget",
  not_requested: "not requested",
  file_unavailable: "a file was unavailable",
  not_utf8: "not UTF-8 text",
  too_many_lines: "too many lines",
  invalid_json: "not valid JSON",
  not_an_object: "not a JSON object",
  unsupported_lockfile_version: "an unsupported lockfile version",
};

export function reasonText(code: string | undefined): string {
  if (!code) return "";
  return REASONS[code] ?? code.replaceAll("_", " ");
}

export type Tone = "gap" | "cap" | "flow" | "quiet";

// What lies next to a passage, in words, and how loudly to show it.
export function edgeText(e: Edge, where: "before" | "after"): { text: string; tone: Tone } {
  switch (e.state) {
    case "omitted":
      return { text: `${e.lines} ${e.lines === 1 ? "line" : "lines"} omitted · ${reasonText(e.reason)}`, tone: "gap" };
    case "withheld":
      return { text: "A withheld line", tone: "gap" };
    case "not_received":
      return { text: "The rest of the log was not received", tone: "gap" };
    case "not_listed":
      return { text: "Lines not listed: unchanged, or past the listing limit", tone: "quiet" };
    case "continues":
      return { text: where === "before" ? "Continues from the passage before" : "Continues in the next passage", tone: "flow" };
    case "start_of_log":
      return { text: "Start of the log", tone: "cap" };
    case "end_of_log":
      return { text: "End of the log", tone: "cap" };
    case "start_of_file":
      return { text: "Start of the file", tone: "cap" };
    case "end_of_file":
      return { text: "End of the file", tone: "cap" };
  }
  return { text: e.state.replaceAll("_", " "), tone: "quiet" };
}

export function rowState(r: SourceRow): string {
  if (r.input !== "source_context") return r.status === "present" ? `present · ${r.extent ?? "extent unknown"}` : "missing";
  const file = r.file_status ? r.file_status.replaceAll("_", " ") : "";
  return r.status === "compared" ? `compared · ${file}` : `not compared · ${reasonText(r.reason)}`;
}

export function short(hash: string, n = 10): string {
  return hash.slice(0, n);
}
