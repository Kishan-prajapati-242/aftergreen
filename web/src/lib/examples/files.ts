// The synthetic example's files, as text: see examples.ts.
import aFailed from "./case-a-failed.json?raw";
import aBaseline from "./case-a-baseline.json?raw";
import aSupplement from "./case-a-supplement.json?raw";
import bFailed from "./case-b-failed.json?raw";
import bBaseline from "./case-b-baseline.json?raw";
import bSupplement from "./case-b-supplement.json?raw";
import cFailed from "./case-c-failed.json?raw";
import cBaseline from "./case-c-baseline.json?raw";
import cSupplement from "./case-c-supplement.json?raw";

export const FILES = {
  "case-a": { failed: aFailed, baseline: aBaseline, supplement: aSupplement },
  "case-b": { failed: bFailed, baseline: bBaseline, supplement: bSupplement },
  "case-c": { failed: cFailed, baseline: cBaseline, supplement: cSupplement },
};
