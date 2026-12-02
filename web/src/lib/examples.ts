// The public synthetic example: the three inputs of each case of the
// synthetic retrieval evaluation, byte for byte (the Go demo test checks
// them), so that a new question can be ranked without anyone's files. They
// hold only invented evidence; no evaluator file is copied. They load, as a
// part of the page's own code, only when chosen.
import type { Role } from "./ask.ts";

export const EXAMPLE_CASES = [
  { id: "case-a", title: "Case A" },
  { id: "case-b", title: "Case B" },
  { id: "case-c", title: "Case C" },
] as const;
export type ExampleId = (typeof EXAMPLE_CASES)[number]["id"];

export function isExample(id: string): id is ExampleId {
  return EXAMPLE_CASES.some((c) => c.id === id);
}

export async function loadExample(id: ExampleId): Promise<Record<Role, Uint8Array>> {
  const { FILES } = await import("./examples/files.ts");
  const enc = new TextEncoder();
  const f = FILES[id];
  return { failed: enc.encode(f.failed), baseline: enc.encode(f.baseline), supplement: enc.encode(f.supplement) };
}
