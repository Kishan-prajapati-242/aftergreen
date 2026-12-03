# contracts

Offline contracts for evidence bundles, success artifacts, comparison results, inspection results, pair comparison results, source context supplements and retrieval views, with their test cases:

- shared bundle cases for the Go and TypeScript validators;
- success artifact cases for the Go validator;
- synthetic inspection cases for the inspector;
- synthetic pair comparison cases;
- synthetic source context cases, with a second implementation that checks them.

Nothing here touches the network, GitHub, a model or a hosted service. The source context contract describes requests that `aftergreen-source` makes; its cases and `check.py` are offline.

| Path | Contents |
| --- | --- |
| `bundle-v0.md` | Bundle contract v0: simulated evidence. Normative rules for limits, strict JSON, objects, line mapping, digest, error codes and pointers |
| `bundle-v1.md` | Bundle contract v1: one failed job collected from a public repository. It shares v0's profile and adds collection, redaction and download claims |
| `success-v0.md` | Success artifact contract v0: one successful job of a public repository, captured as a provisional baseline for one failed job. Not a bundle and not a comparison; bundles v0 and v1 are unchanged |
| `comparison-v0.md` | Comparison result contract v0, computed from a v0 bundle. v1 bundles are refused by name |
| `inspection-v0.md` | Inspection result contract v0, computed from a v1 bundle: mechanical observations with line citations, and limitations. No log text, no cause |
| `cases-inspection-v0/` | Synthetic v1 input bundles (`bundles/`) and their expected inspections (`expected/`), with the script that derived the expected files |
| `pair-comparison-v0.md` | Pair comparison result contract v0, computed from one failed v1 bundle and one success artifact captured for it. Always indeterminate; no log text, no cause |
| `cases-pair-comparison-v0/` | Synthetic input pairs (`inputs/`), their expected results (`expected/`), and a `manifest.json` that gives each case's expected result or refusal |
| `source-context-v0.md` | Source context supplement contract v0: the workflow file and named npm files read at each run's head commit, with line-cited differences. Run-head source context, not checkout evidence; no cause. Keeps selected, redacted text |
| `cases-source-context-v0/` | Synthetic source files (`sources/`), their expected results (`expected/`), a `manifest.json`, and `check.py`, which recomputes the expected results as a second implementation of the contract |
| `retrieval-v0.md` | Retrieval view contract v0: passages of included log lines and kept source, ranked for one question by a deterministic BM25 baseline, with cited line spans and coverage. Scores are retrieval relevance, not cause; the view keeps copied text. Its synthetic evaluation is in [eval/retrieval](../eval/retrieval/README.md) |
| `retrieval-v1.md` | Retrieval view contract v1: v0's ranking and cards, plus the question's function words (a fixed list of 206 English closed-class words) and the number of matched passages that share any other word, so that a view can say when no passage of its inputs shares more than common words with a question. v0 is unchanged; the web prototype's new-question page asks for v1 |
| `cases/`, `cases-v1/` | Test bundles and a `manifest.json` per version, which states every case's expected result |
| `cases-success-v0/` | Synthetic success artifacts and a `manifest.json` in the same form, with `derive.py`, which derives the case files' digests independently of the Go validator |
| `go/` | Go module `aftergreen/contracts`: package `bundle` (`Validate`, `ValidateV1`, `DigestV1`, `ValidateSuccessV0`, `DigestSuccessV0`) and the `aftergreen-validate` command. Standard library only |
| `ts/` | TypeScript validators (`bundle.ts`, `bundle-v1.ts`) and `validate.ts`, for the built-in type stripping of Node 22.18 or later. No npm dependencies |

## Run the tests

From the repository root:

```sh
(cd contracts/go && GOTOOLCHAIN=local go test ./...)
node --test contracts/ts/bundle.test.ts contracts/ts/bundle-v1.test.ts contracts/ts/validate.test.ts
```

`GOTOOLCHAIN=local` stops Go from downloading a different toolchain; `go.mod` requires Go 1.27.3. For each version, both suites read the same manifest. For each case they must produce:

- the expected result: accept or reject;
- on rejection, the expected error code and JSON Pointer;
- on acceptance, the expected digest.

Both suites also fail if any error code has no case. A further check gives every accepted v1 case to the v0 validator, and every accepted v0 case to the v1 validator, and expects each to be rejected.

Check one file from the command line. Both commands print the same single JSON line, with no content from the file except a printable-ASCII pointer. The syntax is:

```text
aftergreen-validate -schema v0|v1 FILE
node contracts/ts/validate.ts -schema v0|v1 FILE
```

For example, from the repository root:

```sh
(cd contracts/go && GOTOOLCHAIN=local go run ./cmd/aftergreen-validate -schema v1 ../cases-v1/valid-producer-fixture.json)
node contracts/ts/validate.ts -schema v1 contracts/cases-v1/valid-producer-fixture.json
```

## Success artifact cases

- **Validator:** only the Go validator checks `cases-success-v0/`; there is no TypeScript validator for this contract yet. `aftergreen-validate` checks bundles v0 and v1 only. A success artifact is checked by `ValidateSuccessV0`, which `aftergreen-pair` also runs on its baseline input before comparing. The Go tests also give every accepted success case to the v0 and v1 validators, and every accepted bundle case to the success validator, and expect each to be rejected.
- **Digests:** the digests of the case files were derived by `cases-success-v0/derive.py`, a separate Python implementation of the contract's section 7. That includes the two rejected files, `reject-job-log-missing.json` and `reject-jobs-completed-under-listed.json`, so that each is rejected only for the rule it breaks. The Go tests require the validator to give the stored digests of the accepted cases, and every case file to store the digest of its own evidence members. They do not run `derive.py`; run it by hand to check that the stored digests are the ones it derives:

  ```sh
  python3 -I contracts/cases-success-v0/derive.py
  ```

## Inspection cases

- **Input bundles** in `cases-inspection-v0/bundles/` come from the Go producer (`collector/logbundle`), applied to synthetic logs in `collector/inspect/cases_test.go`. They are labelled `simulated`. That test fails if a stored bundle no longer matches the producer's output.
- **Expected results** in `cases-inspection-v0/expected/` are derived by `cases-inspection-v0/oracle.py`, a separate Python implementation of the contract. Running it rewrites every expected file from the input bundles. In `ambiguous-steps`, the producer's step spans ([docs/collector.md](../docs/collector.md)) include lines 150–208, so its observations at lines 212 and 230 cite the header-shaped line at 150. `failure-in-middle` and `redacted-and-long` leave a step undetermined because of omitted lines:

  ```sh
  python3 -I contracts/cases-inspection-v0/oracle.py
  ```

- **Tests:** the Go tests in `collector/inspect` require the inspector to reproduce every expected file, and its verifier to accept each one and to reject forged variants.

## Pair comparison cases

- **Inputs** in `cases-pair-comparison-v0/inputs/` come from the Go producers (`collector/logbundle`), applied to synthetic logs in `collector/pair/pair_test.go` and `collector/pair/cases_test.go`. They are labelled `simulated`. The two `tampered-` files are copies with one included line changed and the digest left as it was. A test fails if a stored input no longer matches the producers' output.
- **Expected results** in `expected/` are kept apart from the inputs. They are the Go implementation's output, recorded once the hand-written tests in `collector/pair/pair_test.go` passed. Those tests state the expected rows, log facts, observations, matches, unresolved items, limitations and refusals, derived by hand from the synthetic logs. The stored files detect changes; they are not an independent derivation.
- **The manifest** gives each case's input pair and either its expected result file or its expected refusal, written by hand.
- **Tests:** the Go tests in `collector/pair` require the comparison to reproduce every expected file byte for byte and the verifier to accept it, and every refusal to match. After a deliberate change, first make the hand-written tests pass, then regenerate the inputs and results, and review the difference:

  ```sh
  (cd collector && GOTOOLCHAIN=local go test ./pair -run 'TestCompare|TestRows|TestVerify|TestEncode|TestResult')
  (cd collector && GOTOOLCHAIN=local go test ./pair -run 'TestCase' -update-cases)
  ```

## Source context cases

- **Sources** in `cases-source-context-v0/sources/` are synthetic workflow files, manifests and lockfiles, one directory per case and side. They were written for these tests and are not from any repository. A role whose file is absent on both sides was not requested. `manifest.json` names a file that is missing on one side, and the lines whose kept text must be redacted or withheld.
- **Expected results** in `expected/` hold each case's file entries and its workflow, manifest and lockfile comparisons. They are the Go implementation's output, recorded once the hand-written tests in `collector/source/source_test.go` passed. The cases bind to the synthetic pair `npm-failure` of `cases-pair-comparison-v0/`.
- **`check.py`** recomputes every expected file from the sources, with the Python standard library only. It was written from the contract by the author of the Go code, from the same reading of it. Agreement shows that two implementations agree, not that either matches the contract where both read it the same way. Redaction is not reimplemented: a kept string must equal its cleaned source text, except on the declared lines, which must be redacted or withheld, with no digest, and no declared secret may appear.
- **Tests:**

  ```sh
  python3 -I contracts/cases-source-context-v0/check.py
  (cd collector && GOTOOLCHAIN=local go test ./source -run TestSourceCases)
  ```

  After a deliberate change, first make the hand-written tests pass. Then regenerate with `-update-cases`, run `check.py`, and review the difference.

## Case manifest

This section describes the bundle and success artifact manifests; the pair comparison manifest is described [above](#pair-comparison-cases). Each case has an `id`, an optional `note`, an `input` and an `expect`.

An `input` takes one of these forms:

- `file`: a case file, used unchanged.
- `base`: a case file, then optional edits:
  - `replace`: a list of `{find, with | with_hex | with_repeat}`. Every `find` must occur exactly once, and edits are applied in order.
  - `pad_to_bytes`: appends ASCII spaces until the input reaches that size.
- `raw` or `raw_hex`: literal input text, or bytes given as hex.

Large inputs, such as the 128 KiB boundary cases, are generated during the test instead of being stored.

`expect` is one of:

- `{"result": "accept", "evidence_sha256": ...}`
- `{"result": "reject", "code": ..., "pointer": ...}`. An absent `pointer` means the empty string.

The v0 manifest's `canonical_vectors` checks the digest encoding (bundle-v0.md section 7) against byte strings written out in the manifest, whose digests were checked with `shasum -a 256`.

## About the case data

None of the case bundles was collected from GitHub.

- **v0 bundles** are simulations of a stale-lockfile `npm ci` failure, written for these tests.
  - The repository, workflow, run, job and commit IDs are invented. Do not look them up.
  - Omitted ranges stand for lines that were never written; they exist to exercise the format.
  - The package names are fictional (`@simulated/...`), and the lockfile is simplified.
- **v1 bundles:**
  - `valid-collected-job-log.json` is synthetic data written for these tests. It is in the `collected_public` shape only to exercise that evidence class. Its `case_id` is `synthetic-collected-shape`, and `example-org/example-repo` and every ID in it are invented.
  - `valid-simulated-log-missing.json` is written for these tests and labelled `simulated`.
  - `valid-producer-fixture.json` is the output of the Go producer (`collector/logbundle`) for the invented fixture log and mocked API responses in `collector/github/bundle_test.go`.
    - It is labelled `simulated`, and that test fails if the producer's output changes.
    - Its `authentication` is `gh_cli` because the test puts a stand-in credential source in place of the GitHub CLI. No real login was used.
- **Success artifacts:** the cases in `cases-success-v0/` are written for these tests. `example-org/example-repo` and every ID, time, hash and line in them are synthetic. The job log's `received_sha256` is not the hash of a log, since no log exists for these lines. It is the SHA-256 of the phrase `synthetic baseline log, not received from anywhere`, with no newline.
- **Inspection cases:** the input bundles in `cases-inspection-v0/bundles/` are the Go producer's output for synthetic logs written for these tests, and are labelled `simulated` ([Inspection cases](#inspection-cases)). Their expected files are derived from them by the oracle.
- **Pair comparison cases:** the inputs in `cases-pair-comparison-v0/inputs/` are the Go producers' output for synthetic logs written for these tests, and are labelled `simulated`. `example-org/example-repo`, `example-org/example-renamed`, every workflow path and runner label, and every ID, commit SHA and time in them are invented ([Pair comparison cases](#pair-comparison-cases)).
- **Source context cases:** every file in `cases-source-context-v0/sources/` was written for these tests. The package names, versions and registry URLs follow npm's public registry layout, but the `sha512-EXAMPLE-…` integrity values are invented, so no entry describes a real package file. The values that redaction must remove, such as `hunter2-example` and `abc123`, are short invented strings, not credentials.
- **Identifiers** such as `case_id`, the repository name and the package name are neutral on purpose: an identifier must not give away the diagnosis.
