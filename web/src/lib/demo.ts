// The synthetic demo: views that the Go retriever built from the synthetic
// inputs its evaluation also uses, for questions written for the demo, and
// checked with its Check (collector/retrieve/demo_test.go). Each still goes
// through parseView here, as an imported view does. No evaluation label is
// used.
import { parseView, type View } from "./view.ts";
import a1 from "./demo/views/case-a-1.json";
import a2 from "./demo/views/case-a-2.json";
import a3 from "./demo/views/case-a-3.json";
import b1 from "./demo/views/case-b-1.json";
import b2 from "./demo/views/case-b-2.json";
import b3 from "./demo/views/case-b-3.json";
import c1 from "./demo/views/case-c-1.json";
import c2 from "./demo/views/case-c-2.json";
import c3 from "./demo/views/case-c-3.json";

export interface DemoCase {
  id: string;
  title: string;
  summary: string;
  views: View[];
}

function views(...raw: unknown[]): View[] {
  return raw.map((x) => {
    const r = parseView(x);
    if (!r.ok) throw new Error("a demo view is not readable");
    return r.view;
  });
}

export const DEMO_CASES: DemoCase[] = [
  {
    id: "case-a",
    title: "Case A",
    summary: "In these views: the two workflow files differ at line 10, and in the failed job log 11 lines outside the selected span lie between two listed cards.",
    views: views(a1, a2, a3),
  },
  {
    id: "case-b",
    title: "Case B",
    summary: "In these views: one package.json entry and one package-lock.json entry differ between the sides, and in the failed job log 3 lines outside the selected span lie between two listed cards.",
    views: views(b1, b2, b3),
  },
  {
    id: "case-c",
    title: "Case C",
    summary: "In these views: the two workflow files differ at line 10, one failed-log card sits between 36 and 35 omitted lines and holds a redaction marker, and the baseline log has 3 lines withheld by redaction.",
    views: views(c1, c2, c3),
  },
];
