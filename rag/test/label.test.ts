import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLabel, parseNumbered } from "../src/label.ts";
import { relevanceErrors, type FreshCase } from "../src/fresh.ts";

const log = parseNumbered(
  ["1| Run npm test", "2|   1) parser handles empty input", "3|      AssertionError: expected 2 to equal 3", "4| [line withheld: redacted]", "5| ##[error]Process completed with exit code 1.", ""].join("\n"),
);

const good = () => ({
  root_cause: { summary: "The parser test fails on empty input.", category: "test_assertion" },
  required_signals: [
    { type: "failed_test", value: "parser handles empty input", importance: "critical", evidence_lines: [[2, 2]] },
    { type: "exit_code", value: "exit code 1", aliases: ["code 1"], importance: "optional", evidence_lines: [[5, 5]] },
  ],
  evidence_spans: [{ start_line: 2, end_line: 3, reason: "the failing test and its assertion" }],
  expected_diagnosis: { must_mention: ["parser handles empty input"], must_not_claim: ["network"] },
});

test("numbered.txt parses to lines by number, a withheld line as null", () => {
  assert.equal(log.get(2), "  1) parser handles empty input");
  assert.equal(log.get(4), null);
  assert.equal(log.size, 5);
});

test("a label that follows the schema and cites lines of the log passes", () => {
  assert.deepEqual(checkLabel(good(), log, 5), { errors: [], warnings: [] });
});

test("schema breaks are errors, named by field", () => {
  const gt: any = good();
  gt.root_cause.category = "flaky";
  gt.required_signals[0].importance = "high";
  gt.required_signals[1].type = "thing";
  gt.evidence_spans = [];
  gt.expected_diagnosis.must_not_claim = [];
  const { errors } = checkLabel(gt, log, 5);
  assert.deepEqual(errors, [
    "root_cause.category: not one of the schema's categories",
    "required_signals[0].importance: must be critical, important or optional",
    "required_signals[1].type: not one of the schema's signal types",
    "evidence_spans: needs at least one item",
    "expected_diagnosis.must_not_claim: needs at least one item",
  ]);
  assert.deepEqual(checkLabel([], log, 5).errors, ["not a JSON object"]);
});

test("cited lines must be in the log and not withheld; signal values and aliases must be in the log, on their evidence lines", () => {
  const gt: any = good();
  gt.evidence_spans = [{ start_line: 3, end_line: 9, reason: "r" }, { start_line: 4, end_line: 4, reason: "r" }, { start_line: 3, end_line: 2, reason: "r" }];
  gt.required_signals[0].evidence_lines = [[3, 3]];
  gt.required_signals[1].aliases = ["code 2"];
  gt.required_signals.push({ type: "command", importance: "optional", evidence_lines: [[1, 1]] });
  gt.required_signals.push({ type: "package", value: "left-pad", importance: "optional", evidence_lines: [[1, 1]] });
  assert.deepEqual(checkLabel(gt, log, 5).errors, [
    "required_signals[0].value: not on its evidence lines",
    "required_signals[1].aliases[0]: not in the log",
    "required_signals[2]: has neither value nor file, so no diagnosis can mention it",
    "required_signals[3].value: not in the log",
    "evidence_spans[0]: line 9 is past the log's 5 lines",
    "evidence_spans[1]: line 4 is withheld in the log",
    "evidence_spans[2]: starts after it ends",
  ]);
});

test("a must_mention item not in the log and an unknown category without an expected abstention are warnings", () => {
  const gt: any = good();
  gt.root_cause.category = "unknown";
  gt.expected_diagnosis.must_mention.push("flaky");
  assert.deepEqual(checkLabel(gt, log, 5), {
    errors: [],
    warnings: ["root_cause.category is unknown but expected_abstention is not true", "expected_diagnosis.must_mention[1]: not in the log"],
  });
  gt.expected_abstention = true;
  assert.equal(checkLabel(gt, log, 5).warnings.length, 1);
});

test("relevance marks must cover every case, and only records of the case's memory pool", () => {
  const cases = [{ case_id: "a", memory_pool: ["r1", "r2"] }, { case_id: "b", memory_pool: [] }] as unknown as FreshCase[];
  assert.deepEqual(relevanceErrors({ a: { relevant: ["r1"] }, b: { relevant: [] } }, cases), []);
  assert.deepEqual(relevanceErrors({ a: { relevant: ["r3", "r1", "r1"] }, c: { relevant: [] } }, cases), [
    "c: not a case of the set",
    "a: 1 marked records are not in its memory pool",
    "a: a record is marked twice",
    "b: no marks",
  ]);
});
