# Success artifact contract v0

Version string `aftergreen.success.v0`. This document is normative. If the validator or a case disagrees with it, that is a defect.

- **Validator:** the Go validator (`go/bundle`, function `ValidateSuccessV0`), checked against the cases in `cases-success-v0/`. There is no TypeScript validator for this contract yet.
- **Relation to the bundles:** bundle contracts v0 and v1 are unchanged. A v1 bundle holds one failed job only, and a successful job is never written as one. The v0 and v1 validators reject every success artifact, and this validator rejects every bundle.

A success artifact holds what a producer gathered for one successful job of a public GitHub Actions push run, captured as a possible baseline for one failed job:

- the run and job metadata, as the GitHub API reported it;
- the identity of the failed job it was checked against;
- what is known about when the whole successful run completed;
- the job log, after its lines were numbered, cleaned of terminal controls, redacted and selected;
- the sources the producer did not obtain, listed as missing.

**Every artifact is provisional.** v0 has one status, `provisional`. It means that the producer's pairing checks passed (section 8), not that the run is shown to be comparable with the failed one:

- The API reports no completion time for a run, so whether the whole successful run finished before the failed run started is `unresolved` (`run_completion`).
- Checkout and matrix are unresolved, and `head_sha` is run metadata.
- The workflow file, manifest and lockfile are not collected.
- It is not a comparison. A failed bundle and a success artifact are compared by `pair-comparison-v0.md`, whose result is always indeterminate.

Everything in an artifact is a producer claim. A valid artifact proves its structure and the orders that section 6 checks among its timestamps, not that it came from GitHub or that every secret was removed (section 10).

## 1. Input bytes and JSON profile

Identical to `bundle-v1.md` section 1: at most 131,072 raw bytes, UTF-8, one strict JSON value, at most 16 nested containers, no repeated member names, non-negative integers up to 2^53 − 1, and no member accepts `true`, `false` or `null`.

## 2. Evaluator-only member names

Identical to `bundle-v0.md` section 2 (`evaluator_field`).

## 3. Objects and members

The checking procedure, the Redaction, Checkout and Matrix forms and the value rules are those of `bundle-v1.md` section 3.

### Artifact (top-level object; every member required)

| Member | Rule |
| --- | --- |
| `schema` | `"aftergreen.success.v0"` |
| `case_id` | as in bundle v1 |
| `evidence_class` | `"collected_public"` or `"simulated"`, as in bundle v1 |
| `created_at` | timestamp: when the producer wrote the artifact |
| `status` | `"provisional"`. v0 accepts no other value |
| `collection` | Collection, as in bundle v1 |
| `redaction` | Redaction, as in bundle v1 |
| `selection` | `"aftergreen.success-selection.1"`: the rule that chose the job log's included lines, described in the collector documentation |
| `failed_reference` | Failed reference |
| `run` | Run |
| `run_completion` | Run completion |
| `sources` | array of Sources. More than 20 entries → `too_many_sources`, checked before the entries. After the entries, `id` values must be strictly ascending by byte value |
| `evidence_sha256` | hex64 (section 7) |

### Failed reference (every member required)

The failed job the successful job was checked against. It identifies that job; it is not a copy of its evidence.

| Member | Rule |
| --- | --- |
| `repository_id` | integer ≥ 1 |
| `run_id` | integer ≥ 1 |
| `run_attempt` | integer ≥ 1 |
| `job_id` | integer ≥ 1 |
| `created_at` | timestamp: when the failed run was created |
| `attempt_started_at` | timestamp: when the failed attempt started |

### Run (every member required, in this order)

Bundle v1's Run, with three differences: `role` is `"baseline"`, `created_at` is added, and `job.conclusion` is `"success"`.

| Member | Rule |
| --- | --- |
| `role` | `"baseline"` |
| `repository` | as in bundle v1 (`visibility` `"public"`) |
| `workflow` | as in bundle v1 |
| `run_id` | integer ≥ 1 |
| `run_attempt` | integer ≥ 1 |
| `created_at` | timestamp: when the run was created, as the API reported it |
| `attempt_started_at` | timestamp: when this attempt started, as the API reported it |
| `event` | `"push"` |
| `branch` | as in bundle v1 |
| `head_sha` | sha: run metadata, not a checkout claim |
| `job` | as in bundle v1, with `conclusion` `"success"` |
| `checkout` | Checkout, as in bundle v1 |
| `matrix` | Matrix, as in bundle v1 |
| `runner` | Runner, as in bundle v1 |

As in v1, after the members, `job.completed_at` must not be earlier than `job.started_at` → `schema_violation` at `/run/job/completed_at`.

### Run completion (every member required)

What the producer knows about when the whole successful run, not only its job, completed.

| Member | Rule |
| --- | --- |
| `status` | `"unresolved"`: the API reports no completion time for a run. v0 accepts no other value |
| `jobs_listed` | integer ≥ 1: the jobs in the attempt's complete job list |
| `jobs_completed` | integer ≥ 1: how many of them reported status `completed` and a `completed_at`. It must equal `jobs_listed` (section 6): v0 holds no artifact whose counts say that a listed job did not report its completion |
| `latest_job_completed_at` | timestamp: the latest `completed_at` among the jobs counted in `jobs_completed`. A run's jobs completing is not the run completing, so this is not the run's completion time |
| `run_updated_at` | timestamp: the attempt's `updated_at`, as the API reported it. A run can be updated after it completes, so this is not a completion time either. v0 requires no order between it and any other timestamp, and draws no conclusion from it about the run's completion, as a lower or an upper bound |

### Source

As in bundle v1, with `run_role` `"baseline"`.

## 4. Original line numbers

As in `bundle-v1.md` section 4, with the same producer rules and the same line-map checks (`line_map_invalid`).

## 5. Required sources

The run has exactly one source of each kind: `job_log`, `workflow_file`, `manifest` and `lockfile`.

- A kind with no source → `missing_source_entry` at `/run`.
- Two sources of the same kind → `schema_violation` at `/sources/<j>/kind`, where `j` is the second.
- The `job_log` must be present, with `extent` `complete` → otherwise `schema_violation` at its `status`, or at its `extent`. A partial log is never written as a success artifact.
- The other three must be missing → otherwise `schema_violation` at their `status`. v0 does not hold them.

## 6. Cross-checks

These run after sections 1–3 pass, in this order. Each failure is `schema_violation` at the pointer given, unless another code is named.

1. Required sources (section 5), in the order the kinds are listed there, then the job log's status and extent, then the other sources' status, in array order.
2. A `workflow_file` source with a `path` that differs from `run.workflow.path` → at `/sources/<j>/path`.
3. `evidence_class` `collected_public` with `redaction.status` `none` → at `/redaction/status`.
4. The pairing, all at the member named:
   1. `run.repository.id` must equal `failed_reference.repository_id` → `/failed_reference/repository_id`.
   2. `run.run_id` must differ from `failed_reference.run_id` → `/failed_reference/run_id`.
   3. `failed_reference.created_at` ≤ `failed_reference.attempt_started_at` → `/failed_reference/attempt_started_at`.
5. The timeline. Timestamps are compared as instants; equal is allowed unless "strictly" is said.
   1. `run.created_at` strictly before `failed_reference.created_at` → `/run/created_at`.
   2. `run.created_at` ≤ `run.attempt_started_at` → `/run/attempt_started_at`.
   3. `run.attempt_started_at` strictly before `failed_reference.attempt_started_at` → `/run/attempt_started_at`.
   4. `run.attempt_started_at` ≤ `run.job.started_at` → `/run/job/started_at`.
   5. `run.job.completed_at` strictly before `failed_reference.attempt_started_at` → `/run/job/completed_at`.
   6. `run_completion.jobs_completed` equal to `run_completion.jobs_listed` → `/run_completion/jobs_completed`.
   7. `run_completion.latest_job_completed_at` ≥ `run.job.completed_at` → `/run_completion/latest_job_completed_at`.
   8. `run_completion.latest_job_completed_at` strictly before `failed_reference.attempt_started_at` → `/run_completion/latest_job_completed_at`.
6. Line maps of present sources (section 4).
7. Spans: `checkout.evidence`, then `matrix.evidence` (if present), then `runner.evidence`, as in bundle v1 (`unknown_reference`, `span_invalid`).

## 7. Evidence digest

`evidence_sha256` is the lowercase hexadecimal SHA-256 of:

```text
"aftergreen.success.evidence.v0\n" || enc(E)
```

E contains exactly the artifact's `schema`, `evidence_class`, `status`, `collection`, `redaction`, `selection`, `failed_reference`, `run`, `run_completion` and `sources` members, as parsed. Left out: `case_id`, `created_at` and `evidence_sha256`. `enc` is the canonical encoding of `bundle-v0.md` section 7. A recomputed digest that differs → `digest_mismatch` at `/evidence_sha256`, the last check.

## 8. What a producer checks before writing one

This section is informative: these are the producer's checks, and the validator cannot repeat them. A producer writes an artifact only when all of these passed.

1. Both runs, both attempts and both complete, attempt-specific job lists were requested afresh. Both repositories are stated public, and the run, attempt and job identities are the pinned ones.
2. The two runs are in the same repository (ID and name), of the same workflow ID, both `push`, and on the same branch name.
3. The failed attempt is completed with conclusion `failure`. The successful attempt is completed with conclusion `success`.
4. The failed job's conclusion is `failure`. The successful job's status is `completed` and its conclusion `success`. Both state the pinned attempt as their `run_attempt`.
5. Both jobs have a name. The two names are equal, and in each complete job list exactly one job has it.
6. Both jobs ran within their attempts: the attempt's start ≤ the job's start ≤ its completion.
7. The successful run was created before the failed run, its attempt started before the failed attempt, and its job completed before the failed attempt started.
8. Every listed job of the successful attempt, the pinned one included, states the pinned run and attempt and the status `completed`, and the attempt's start ≤ its start ≤ its completion < the failed attempt's start. One that completed later shows that the whole run did not finish before the failed run. One whose metadata is missing or contradictory may not have finished. Either way no artifact is written, so `jobs_completed` equals `jobs_listed` (section 6). Even then the whole run's completion is not established (section 10).
9. Before any credential is obtained or log requested, the artifact's metadata validates: the artifact is built with a job log that holds no line and checked against sections 1–6.
10. The job log was received completely, within the size limit, and the artifact validates and holds no piece of the credential.

## 9. Results and error codes

As in bundle v1: the first failing check's `code` and `pointer`, and on acceptance the digest. v0 uses exactly bundle v0's error codes.

## 10. What v0 does not check or establish

- **Everything bundle v1 section 9 lists**, for the same reasons: origin, collection claims, redaction completeness, checkout, matrix and runner claims. As there, all strings are untrusted data. Later stages must:
  - escape them for HTML and terminals;
  - show invisible characters before a person reviews them;
  - never follow instructions found in them;
  - send a model exactly the text that was shown for review. A success artifact keeps more script, `with:` and `env:` lines than a bundle.
- **The pairing checks of section 8**, beyond what section 6 checks (the repository and run IDs, the timestamps and the job counts): the failed job's own evidence is not in the artifact.
- **That the whole successful run finished before the failed run started.** `run_completion` records two timestamps that are not completion times, and counts stating that every listed job reported its completion. A run's listed jobs completing is not the run completing.
- **That the runs are comparable.** The two commits may differ in workflow, dependencies and job definition, and their ancestry is not checked. A matching job name does not establish the same job.
- **That the log's included lines are the relevant ones.** The selection rule is a fixed rule for passing logs; it does not look for errors.
