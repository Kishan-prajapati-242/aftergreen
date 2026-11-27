# Pair comparison result contract v0

Version string `aftergreen.pair-comparison.v0`. This contract is normative. It is implemented by the Go package `collector/pair` and the command `aftergreen-pair`. The hand-written tests in `collector/pair` state expected values derived from synthetic logs. The synthetic cases in `cases-pair-comparison-v0/` hold results recorded from this implementation, which detect changes.

A pair comparison is computed offline from two documents:

- one failed bundle v1 (`bundle-v1.md`);
- one success artifact v0 (`success-v0.md`) that was captured as a baseline for that failed job.

It lists mechanical differences side by side, the observations of fixed patterns in the included log lines of each, and what neither document establishes. Computing it involves no network, no model and no GitHub.

- **Indeterminate.** A result never says that the two runs are comparable, that a difference caused the failure, or what a cause is. Its `status` is always `indeterminate`. A difference is a fact to investigate.
- **Two kinds of input stay apart.** The success artifact is not converted into a bundle, and the v0 comparison (`comparison-v0.md`) is not applied to either input.
- **No copied text.** Every string value in a result is a name defined here, a source `id`, or a value that the input contracts restrict to a fixed form: integers, timestamps, commit SHAs, hex64 digests and enumerated values. Repository names, workflow paths, branches, job names and runner labels are compared, and only `same` or `different` is given. Log text is matched as data and never output.

## 1. Inputs and refusals

The first input is the failed bundle and the second is the baseline. A result is computed only when all of these hold:

1. bundle v1 validation accepts the first input, digest included;
2. success v0 validation accepts the second input, digest included;
3. the baseline's `failed_reference` names the failed bundle's run. These members must be equal, as integers or as timestamp strings:

| `failed_reference` member | Failed bundle member |
| --- | --- |
| `repository_id` | `runs[0].repository.id` |
| `run_id` | `runs[0].run_id` |
| `run_attempt` | `runs[0].run_attempt` |
| `job_id` | `runs[0].job.id` |
| `attempt_started_at` | `runs[0].attempt_started_at` |

4. the baseline's job is another job: its `run.job.id` differs from the failed bundle's `runs[0].job.id`.

`failed_reference.created_at` cannot be checked, because bundle v1 holds no run creation time. Every result says so (section 2).

Otherwise there is no result. The comparison is refused with the first code that applies:

| Code | When |
| --- | --- |
| `inputs_swapped` | success v0 validation accepts the first input, and bundle v1 validation accepts the second |
| `failed_is_success_artifact` | success v0 validation accepts the first input |
| `failed_invalid` | bundle v1 validation rejects the first input. `validator_code` is its code |
| `baseline_is_bundle` | bundle v1 validation accepts the second input |
| `baseline_invalid` | success v0 validation rejects the second input. `validator_code` is its code |
| `reference_mismatch` | rule 3 fails. `fields` lists the `failed_reference` members that differ, in table order |
| `job_id_repeated` | rule 4 fails: one job cannot belong to two runs |

A refusal is `{schema, compared, code}`, with `compared` `false` and `validator_code` or `fields` when the code has one. It holds only fixed names. A validator's pointer is not given, because it can hold member names from the input.

## 2. Result

| Member | Content |
| --- | --- |
| `schema` | `"aftergreen.pair-comparison.v0"` |
| `status` | `"indeterminate"`. v0 has no other value |
| `failed` | `{schema, evidence_sha256, evidence_class}`: `"aftergreen.bundle.v1"`, and the failed bundle's validated evidence digest and evidence class |
| `baseline` | `{schema, evidence_sha256, evidence_class, status}`: `"aftergreen.success.v0"`, the success artifact's validated evidence digest and evidence class, and `"provisional"` |
| `reference` | the checks of rule 3 in table order, each `{field, result}` with result `match`, then `{"field": "created_at", "result": "not_checkable"}` |
| `metadata` | Rows (section 3) |
| `logs` | `{failed, baseline}`: Log facts (section 4) |
| `observations` | `{failed, baseline}`: arrays of Observations (section 5) |
| `counts` | `{failed, baseline}`: Counts (section 5) |
| `unresolved` | Unresolved items (section 6) |
| `limitations` | Limitations (section 6) |

## 3. Metadata rows

A row is `{field, failed, baseline, outcome}`, in the order of this table. `outcome` is `same` or `different`, by exact comparison: integers as integers, strings as bytes, and lists element by element. For `runner_os` and `runner_arch` it is `unknown` when either value is `unknown`. For a field marked "compared", `failed` and `baseline` are absent: their values are free text.

| `field` | Value of each side | Given |
| --- | --- | --- |
| `repository_id` | run's `repository.id` | values. Equal on every result: success v0 binds it to `failed_reference`, and rule 3 binds that to the bundle |
| `repository_full_name` | run's `repository.full_name` | compared |
| `workflow_id` | run's `workflow.id` | values |
| `workflow_path` | run's `workflow.path` | compared |
| `event` | run's `event` | values |
| `branch` | run's `branch` | compared |
| `head_sha` | run's `head_sha` | values. Run metadata, not the checked-out commit |
| `run_id` | run's `run_id` | values. Always different |
| `run_attempt` | run's `run_attempt` | values |
| `attempt_started_at` | run's `attempt_started_at` | values. The baseline's is earlier: success v0 checks it against the bound reference |
| `job_id` | job's `id` | values. Always different (rule 4) |
| `job_name` | job's `name` | compared |
| `job_conclusion` | job's `conclusion` | values: `failure` and `success`. Always different |
| `job_started_at` | job's `started_at` | values |
| `job_completed_at` | job's `completed_at` | values |
| `job_duration_seconds` | `completed_at` − `started_at`, in whole seconds | values |
| `runner_os` | runner's `os` | values. `unknown` outcome when either is `unknown` |
| `runner_arch` | runner's `arch` | values. `unknown` outcome when either is `unknown` |
| `runner_labels` | runner's `labels` | compared |
| `evidence_class` | document's `evidence_class` | values |
| `redaction` | document's `redaction.status` | values |

## 4. Log facts

The job log of each side is its one source with kind `job_log`. Its facts are `{source_id, status}`, and then:

- when the status is `missing`: `missing_reason`;
- when it is `present`, in this order:
  - `extent`, `received_bytes`, `received_sha256` and `line_count`, as the document gives them;
  - `included_lines`: the number of lines listed;
  - `omitted_lines`: an object with the number of omitted lines for each of the four omission reasons, every reason present, 0 if none;
  - `omitted_ranges`;
  - `inline_redactions`: the source's `redactions`.

## 5. Observations and counts

The patterns are those of `inspection-v0.md` section 3: `error_marker` with its marker names, `nonzero_exit` with `exit_code`, and `step_header`. Each is matched on the body of each included line of each side, that is, the line text without one leading timestamp. Omitted lines are never matched. Step attribution (`inspection-v0.md` section 4) is not part of this result; `aftergreen-inspect` gives it for the failed bundle.

An Observation is `{kind, marker, exit_code, citation, other_side}`:

- `marker` is given for `error_marker` only, and `exit_code` for `nonzero_exit` only.
- `citation` is `{source_id, start, end}`, with `start` = `end` = the line's original number.
- `other_side` is `{search, matching_lines, matching_total}`. It reports the included lines of the other side's job log whose body is equal, byte for byte, to this line's body:
  - **`search`:**
    - `all_lines`: the other log is present, its `extent` is `complete`, and it omits no line;
    - `included_lines_only`: the other log is present, and it omits lines or its extent is not `complete`. A line without a match may still be in an omitted line;
    - `log_missing`: there is no other log to search.
  - **`matching_lines`:** citations of the first 3 matching lines by line number.
  - **`matching_total`:** the number of matching lines.

  Matching ignores line numbers and the leading timestamp, and nothing else. A line that differs only in a duration, a port, an exit code or an ID does not match. Bodies are compared after the producers' cleaning and redaction, so two different secrets replaced by the same placeholder give equal bodies. With `included_lines_only`, a line without a match is not shown to be absent from the other log.

Each side's observations are ordered by line number, then by kind: `error_marker` in marker order, then `nonzero_exit`, then `step_header`. Only the first 200 per side are listed.

Counts are `{scope, error_marker, nonzero_exit, step_header, observations}`, over all included lines of that side:

- `scope` names the lines counted: `all_lines`, `included_lines_only` or `log_missing`, defined as for `search` but for this side's own log. With `included_lines_only`, a count of 0 does not show that the log has no such line. The two sides' lines were selected by different rules, so a count that differs between them does not show that the logs differ;
- `error_marker` is an object with every marker name as a key;
- `observations` counts observations before the limit of 200.

## 6. Unresolved items and limitations

`unresolved` lists, in this order:

1. `{item: "whole_run_completion", status: "unresolved", jobs_listed, jobs_completed, latest_job_completed_at, run_updated_at}`, copied from the baseline's `run_completion`. Neither timestamp is a run completion time.
2. `{item: "checkout", failed, baseline}`, each `{status, reason}`, from that side's `checkout`. `reason` is absent when the status is `resolved`. The comparison does not compare checkouts.
3. `{item: "matrix", failed, baseline}`, the same form, from that side's `matrix`.
4. `{item: "commit_ancestry", status: "unresolved"}`. Neither document says whether one commit is an ancestor of the other.
5. `{item: "source_missing", run_role, kind, missing_reason}` for each missing source: the failed side first, then the baseline, each in source `id` order.

`limitations` lists the entries that apply, in this order:

| `code` | Fields | When |
| --- | --- | --- |
| `different_selection_rules` | none | always. The failed log's lines were selected around failure signals; the baseline's were selected by `aftergreen.success-selection.1`. A line included on one side can be omitted on the other |
| `log_missing` | `run_role` | the failed job log is missing. There are no failed observations, and every baseline observation has `search` `log_missing` |
| `log_incomplete` | `run_role`, `extent` | the failed log's extent is `prefix` or `partial`. Its last line may be cut short |
| `line_may_be_cut` | `run_role`, `line` | as for `log_incomplete`, and the last line (`line` = `line_count`) is cited: by a listed failed observation, or as a matching line of a listed baseline observation. A cut line can give another marker, exit code or match: a cut `137` reads `13` |
| `redaction_differs` | none | the two `redaction.status` values differ. A line can differ only because one side was redacted |
| `pairing_differs` | `fields` | any of `repository_full_name`, `workflow_id`, `workflow_path`, `event`, `branch` or `job_name` is `different`. Lists them in section 3 order |
| `observations_truncated` | `run_role`, `total`, `listed` | a side has more than 200 observations |

## 7. Bounds and encoding

- Each input is at most 131,072 bytes: the validators' limit.
- A result is encoded as UTF-8 JSON, as `aftergreen-pair` prints it:
  - members in the order given here, except that the members of `error_marker` and `omitted_lines` are in byte order of their names;
  - two-space indentation, one member or array element per line, and a final newline.
- Its size is bounded by construction: a fixed number of rows and items, at most 200 observations per side and 3 matching lines each. It is at most 1 MiB.

## 8. Verification

`Verify(failed, baseline, result)` recomputes the result from the two inputs and compares it with the given result. It reports a problem for:

- a result longer than 1 MiB (`result_too_large`), checked before anything else;
- inputs that are refused (section 1): the refusal's code;
- a result that is not one JSON document (`result_invalid`);
- a result whose JSON value differs from the recomputed one (`result_mismatch`, with a JSON Pointer to the first difference, given as described below);
- a result with the recomputed value but other bytes (`result_not_canonical`).

**How values are compared:**

- Objects keep their members in document order. A reordered, added, missing or repeated member is a `result_mismatch`, and so is a number written another way, such as `1e0` for `1`.
- Strings are compared as decoded, so whitespace and string escapes are the only differences that give `result_not_canonical`.
- A result nested more than 32 levels deep, or with anything but whitespace after the document, is `result_invalid`.

**How pointers are given:**

- Members are compared by position. The pointer goes to the first member that differs from the recomputed one at its position, in name or in value, or, when the given object ends early, to the first member it lacks. A reordered, repeated or added member is therefore the one named. A missing member is named only when the given object has no member at its position; otherwise the pointer names the member that took its position. When a member's two values are both objects, or both arrays, the pointer goes on inside it by the same rule. Array elements are compared by index, and when one array is longer, the pointer names the first index past the shorter one.
- That member is named only when sections 2 to 6 define its name for that kind of object. Each kind of object has one set of names, covering all of its forms:
  - the top-level object: the members of section 2's table;
  - the `failed` and `baseline` documents: `schema`, `evidence_sha256`, `evidence_class` and `status`;
  - an observation: `kind`, `marker`, `exit_code`, `citation` and `other_side`, whatever its kind;
  - an unresolved item: the members of all five forms in section 6;
  - a limitation: `code` and the fields of section 6's table;
  - `error_marker`: the marker names;
  - `omitted_lines`: the four omission reasons;
  - any other object: the members its section gives it.

  The recomputed object need not have the member: `marker` on a `step_header` observation and `status` on the failed document are named.
- Any other name, however it looks, is not named: the pointer stops at the enclosing object. That includes a name that sections 2 to 6 define only for another kind of object. No other member name from a given result is echoed.
- The pointer is absent when it would be empty: the result's top-level value is not an object, or the first difference is a top-level member whose name is not defined there.

A result verifies only when its bytes equal the recomputed result's.

## 9. What a result does not establish

- that the two runs are comparable, or that any difference matters;
- which commit either job checked out, the matrix values, or whether one commit is an ancestor of the other;
- that the whole baseline run finished before the failed run started;
- the failed run's creation time, and so that the baseline run was created before it. Success v0 checks the baseline's `created_at` against `failed_reference.created_at`, which bundle v1 cannot confirm. The baseline's `head_sha` is given in any case, as the success artifact states it;
- that the runners were the same: the producers write runner OS and arch as `unknown`, and equal labels name a runner type, not an image. The producers keep at most 10 labels that match a fixed pattern, so labels they left out are not compared;
- that two lines with equal bodies held the same text before redaction;
- anything about omitted lines. With `included_lines_only`, a line without a match may still appear in the other log;
- that the documents came from GitHub: both hold producer claims (`bundle-v1.md` section 9, `success-v0.md` section 10).
