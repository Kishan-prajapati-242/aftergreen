# Collector

`collector/` is a Go module, standard library only. It reads one failed job of one public GitHub Actions push run. Then it reports what it found (`aftergreen-probe`), writes an evidence bundle v1 ([contract](../contracts/bundle-v1.md)) of that job (`aftergreen-collect`), audits that bundle's line selection without writing anything (`aftergreen-audit`), previews earlier successful runs that could serve as its baseline (`aftergreen-candidates`), or captures one pinned successful job as a provisional baseline, written as a success artifact ([contract](../contracts/success-v0.md)) (`aftergreen-baseline`). For a failed bundle and its baseline, it can also read the workflow file and named npm files at each run's head commit, as a source context supplement ([contract](../contracts/source-context-v0.md)) (`aftergreen-source`). Offline, it can rank the evidence of a failed bundle, its baseline and a supplement for one question (`aftergreen-retrieve`, [contract](../contracts/retrieval-v0.md)). Requests are read-only `GET`s.

## Commands

Syntax, as run from `collector/` (add `GOTOOLCHAIN=local` before `go`, as in the README, so that Go does not download another toolchain). Square brackets mark optional flags, and `|` separates the choices:

```text
go run ./cmd/aftergreen-probe   [-auth none|gh] [-job JOB_ID] https://github.com/OWNER/REPO/actions/runs/RUN_ID[/attempts/N]
go run ./cmd/aftergreen-collect [-auth none|gh] [-job JOB_ID] -out FILE https://github.com/OWNER/REPO/actions/runs/RUN_ID[/attempts/N]
go run ./cmd/aftergreen-audit   [-auth none|gh] [-job JOB_ID] [-saved BUNDLE] https://github.com/OWNER/REPO/actions/runs/RUN_ID[/attempts/N]
go run ./cmd/aftergreen-candidates [-job JOB_ID] https://github.com/OWNER/REPO/actions/runs/RUN_ID[/attempts/N]
go run ./cmd/aftergreen-baseline [-auth none|gh] -failed-job JOB_ID -job JOB_ID -out FILE https://github.com/OWNER/REPO/actions/runs/FAILED_RUN_ID/attempts/N https://github.com/OWNER/REPO/actions/runs/BASELINE_RUN_ID/attempts/N
go run ./cmd/aftergreen-source [-manifest PATH] [-lockfile PATH] -out FILE FAILED_BUNDLE BASELINE
go run ./cmd/aftergreen-source -check FILE FAILED_BUNDLE BASELINE
go run ./cmd/aftergreen-retrieve -q QUESTION [-k N] -out FILE FAILED_BUNDLE BASELINE SUPPLEMENT
go run ./cmd/aftergreen-retrieve -check VIEW FAILED_BUNDLE BASELINE SUPPLEMENT
```

- **`aftergreen-probe`** prints a JSON report of run, attempt, job and log metadata. It downloads the log, counts and hashes it, and discards it.
- **`aftergreen-collect`** builds a bundle from the log, held in memory, and writes the bundle to `FILE`.
  - `FILE` must not exist, and its directory must. It is created with mode 0600.
  - Stdout gets a JSON summary: counts, digests and the collection report. It never holds log text, a signed URL or a credential.
  - Exit status: 0 for a bundle with a complete job log; 3 for a bundle whose job log is missing or incomplete; 1 when nothing was written; 2 for invalid arguments, before any request.
  - Keep bundles outside version control. A bundle is sanitized, but see [Limitations](#limitations).
- **`aftergreen-audit`** makes the same collection and builds the same bundle, both in memory. It writes nothing, and prints a [selection audit](#selection-audit) of that bundle's line selection: counts and line numbers only.
- **`aftergreen-candidates`** reads the failed run, attempt and jobs as a collection does, then searches for earlier successful runs and prints a [preview of baseline candidates](#baseline-candidates). It downloads no log, sends no credential and writes nothing.
- **`aftergreen-baseline`** re-reads a pinned failed job and a pinned successful job and checks the pair. Only if every check passes, and the artifact's metadata is valid, does it download the successful job's log. It writes a [success artifact](#baseline-capture) to `FILE`, which must not exist. Exit status: 0 when the artifact was written; 1 when nothing was written; 2 for invalid arguments or an unusable `FILE`, before any request; 3 when the artifact was written but the report could not be printed.
- **`aftergreen-source`** reads files for a failed bundle and its baseline at each run's head commit and writes a [source context supplement](#source-context) to `FILE`, which must not exist and must lie under a directory named `imports`. `-check` checks a saved supplement against its two inputs, offline. Exit status: 0 when the supplement was written or checks; 1 when the inputs are refused, nothing was written, or the check finds a problem; 2 for invalid arguments or an unusable `FILE`, before any request; 3 when the supplement was written but the summary could not be printed.
- **`aftergreen-retrieve`** ranks [evidence for a question](#retrieval), offline, and writes the view to `FILE`, which must not exist and must lie under a directory named `imports`. `-check` rebuilds a saved view from its inputs. Exit status: 0 when the view was written, or checks and the check result is printed; 1 when the inputs give no view, an interrupt came after the inputs were read and before the write, the check finds a problem, or the check result cannot be printed; 2 for invalid arguments, an unreadable input or an unusable `FILE`; 3 when the view was written but the summary could not be printed.

Check a bundle with either validator. Both print the same single JSON line. These examples run from the repository root and check the producer fixture stored there. For your own bundle, give its absolute path instead:

```sh
(cd contracts/go && GOTOOLCHAIN=local go run ./cmd/aftergreen-validate -schema v1 ../cases-v1/valid-producer-fixture.json)
node contracts/ts/validate.ts -schema v1 contracts/cases-v1/valid-producer-fixture.json
```

## What a collection does

1. Validate the run reference (owner, repository, run, attempt, job). Invalid input makes no request and is not echoed.
2. Refuse to run if `GODEBUG` turns on Go's HTTP/2 debug logging, which would print request headers and URLs.
3. `GET /rate_limit`, then the run and the selected attempt. All of these requests are unauthenticated.
   - Both run responses must state `"private": false`. Otherwise the collection stops and reports none of that response's content.
   - The attempt must be a completed `push` attempt with conclusion `failure`.
4. List the attempt's jobs from the attempt-specific route: 100 per page, at most 3 pages. Select the single failed job, or the one named by `-job`.
5. **Only now, with `-auth gh`,** obtain the GitHub CLI's stored github.com login (see [Credential](#credential)).
6. `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs`. This is the only request that may carry the credential.
7. Follow its 302 only if the destination passes the [host policy](#network-policy). The download is unauthenticated and is limited to 2 MiB.
8. `aftergreen-collect` and `aftergreen-audit`: build, validate and check the bundle ([From log to bundle](#from-log-to-bundle)). `aftergreen-collect` then writes it; `aftergreen-audit` audits its selection and writes nothing. `aftergreen-probe` builds no bundle.

The collection stops at the first error, limit or ambiguity, such as several failed jobs without `-job`. It never retries.

### Limits

| Limit | Value |
| --- | --- |
| Requests per collection, the download included | 30 |
| Time per request, body included | 15 s |
| Time for the whole collection | 90 s |
| One API response body | 1 MiB |
| Log download | 2 MiB |
| All response bodies together | 8 MiB |

- **Log over the limit:** only its first 2 MiB are read, and it is marked `prefix`.
- **End not verifiable:** an HTTP/1 body with neither Content-Length nor chunked encoding ends when the connection closes, so a cut connection would look complete. It is marked `partial`, never `complete`.
- **Rate limits:** before the run request, the collection stops (`rate_limit_low`) if fewer unauthenticated core requests remain than it could need: 6, or 5 with `-auth gh`. For `aftergreen-candidates` that number is 21. GitHub documents that `GET /rate_limit` itself does not count against the allowance. The collection stops at a reported rate limit, and once a response reports 0 requests remaining, no further API request is sent.

### Network policy

- **API requests** go only to `https://api.github.com`, on routes built from the validated reference. No URL the user supplies is fetched.
- **The redirect** is followed once, without Go's `http.Client` redirect handling. Its destination must be:
  - HTTPS on the default port, with no user information;
  - exactly `productionresultssa<N>.blob.core.windows.net`, with N in 0–19, 30–49 or 100–199.

  That list is a snapshot of GitHub's `GET /meta` from 2026-11-08. It is not widened to make a collection succeed. Wildcards such as `*.blob.core.windows.net` are not trusted.
- **Connections:** every connection must reach a public address on port 443, checked at connect time. Proxy settings are ignored, no cookies are sent, and keep-alive is off.
- **Never recorded:** the signed redirect URL. Only its host is.
- **Error details** are fixed text. GitHub's message is read in memory only to classify the response.

## Credential

`-auth gh` uses the github.com login that the GitHub CLI has stored.

- **How:** after step 4, the collector runs `gh auth token --hostname github.com` as a child process, never through a shell.
  - Stdin is empty, stdout is capped at 4 KiB, and stderr is discarded.
  - `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` are removed from gh's environment.
  - The collector never installs gh or starts a login. If no login is usable, it stops before the job-log request with `credential_unavailable`.
- **When:** only after the repository is shown to be public, the run, attempt and job identities match, and one failed job is selected. Invalid, private or mismatched input never runs gh.
- **Where:** only on the job-log `GET` to `api.github.com`. Before attaching the credential, the code checks the request's host, path and empty query. It is never sent on a metadata request or the log download.
- **Fail-closed checks:** in each case, the check looks for any 12-character piece of the token, in any letter case.
  - A redirect URL that contains a piece is not followed.
  - A report that would contain one is withheld.
  - A bundle that would contain one is discarded.
- **Not known to the collector:** the token's type and scopes. Only `GET` requests are sent, but a gh login may carry write scopes.

## From log to bundle

Package `collector/logbundle` turns the received bytes into the job-log source of a bundle. The raw log and the signed URL are never written, printed or put in an error.

1. **Number the lines first.** Split on LF. A CR directly before an LF is dropped, and a final LF starts no line. Every later step keeps the line's number.
2. **Clean each line.**
   - Malformed UTF-8 becomes U+FFFD, one per run of bad bytes.
   - A byte-order mark on line 1 is dropped.
   - ECMA-48 escape sequences are removed: CSI, OSC, DCS, SOS, PM, APC, and two-byte or intermediate ESC sequences, in 7-bit and C1 forms. An unterminated sequence runs to the end of its line.
   - Then every remaining control character except tab is removed.
3. **Redact with rule set `aftergreen.redaction.1`.** A replacement keeps the line and writes `[REDACTED:<rule>]` in place of the match.
   - **Inline rules, in order:**
     - `private-key`: a one-line `BEGIN … PRIVATE KEY` block;
     - `github-token`: `gh[pousr]_…` and `github_pat_…`;
     - `authorization`: the credential after `Authorization`, a separator (`:`, `=`, `=>` or `:=`) and a scheme, or after `Bearer `;
     - `url-userinfo`: `scheme://user:password@`;
     - `url-query`: the whole query string of an `http(s)` URL, where signed URLs carry their signatures;
     - `aws-key-id`, `slack-token`, `npm-token`, `jwt`;
     - `assignment`: the value after `:`, `=`, `=>` or `:=` following a name that contains password, passwd, pwd, secret, token, api key, access key, private key or client secret.
       - A value with no letter or digit, such as GitHub's `***` mask, is left alone.
       - When another such assignment starts inside the value and ends after it, as in `token: password: x`, the replacement runs on to its end;
     - `email`.
   - **Private-key blocks:** lines from a `BEGIN … PRIVATE KEY` marker with no END after it, through the next END line (or to the end of the log), are withheld whole as `redacted`.
   - **Other readings of a line:** removing a malformed escape sequence can also remove the start of `password=` or of a key marker, and a string logged with backslash escapes (`{\"password\":\"x\"}`) hides its quotes from the rules. Each line is therefore also read with the escape sequences' printable bytes kept, and with `\"` read as `"`.
     - Key markers are searched in the escape-kept reading as well.
     - If any reading differs from the cleaned text and matches any inline rule, the whole line is withheld as `redacted`.
4. **Select lines.**
   - **Candidates:**
     - failure lines: `##[error]`, and `Process completed with exit code` with a non-zero code;
     - other error signals: `npm ERR!`, `npm error`, `Error:`, `ERROR`, `FAIL`, `failed`, `AssertionError`, Python tracebacks, `panic:`, timeouts;
     - 3 lines of context around each;
     - the first 5 and last 20 lines.
   - **Order:** candidates are admitted in that order, later lines first within each group, up to 500 lines and the 128 KiB bundle limit.
   - **Never included:**
     - a line over 2,048 bytes after cleaning, which is then neither redacted nor scanned for signals, or over 2,048 bytes after redaction (`line_too_long` if selected);
     - a withheld line (`redacted`);
     - a candidate over budget (`line_limit`).
   - Every other line is `outside_selected_span`, unless a step span (below) includes it. Every line from 1 to `line_count` is either included or in an omitted range with its reason.
   - **Range limit:** a bundle may hold at most 501 omitted ranges, and every omitted line keeps its exact reason.
     - Many isolated failures, each with its context cut by the budget, can need more ranges than that.
     - In that case, blocks of included lines that lie between `line_limit` lines are left out, least important first. Their lines become `line_limit`, and each block left out merges two ranges into one. The summary's `dropped_to_fit_ranges` counts the lines.
     - The collector tries line budgets from 110,000 bytes down in steps of 1,024 while positive (ending at 432), then 0. It keeps the first selection that fits both the range limit and the 131,072-byte size limit.
     - If none fits, `aftergreen-collect` writes no bundle and reports the omitted-range limit (`logbundle.ErrRangeLimit`). That happens only when even a selection with no included line needs more than 501 ranges. For example, more than about 250 withheld private-key blocks, each followed by an ordinary line, or more than about 500 over-long lines among the selected lines. The budgets are at most 1,024 bytes apart, so a narrow fitting window between two of them can be missed.
     - Metadata that bundle v1 cannot hold, such as a job name over 256 bytes or an unknown log extent, is checked before any line is selected and reported as a metadata problem.
   - **Step spans:** the inspector cites a step header only when the header and every line through the observation are included. Once a selection fits, each included failure line, latest first, gets its step span if the whole span fits. The span runs from the nearest step header at or before the failure line (a line starting with `##[group]Run` and a space, after an optional timestamp) through the failure line.
     - Only failure lines get spans. Another error signal gets a step header cited only when the lines from its header happen to be included, for example inside a failure line's span.
     - A span is added whole or not at all. It is not added when no step header comes before the failure line, or when one of its lines is withheld or over 2,048 bytes. It is also not added when the lines it would add do not fit in the 500 lines or the line budget, or could take the bundle over 131,072 bytes. That size check is conservative: it does not count the bytes the span saves in omitted ranges. Nor is any span added when lines were left out to fit the range limit. The step then stays undetermined.
     - When not every span fits, later failure lines get theirs first, as elsewhere in the selection. An earlier failure line's step may then stay undetermined, although the earlier failure may be the one that matters.
     - Spans come after every other selected line. Every line a span adds was `outside_selected_span`. Adding a span adds no omitted range and changes no other line's reason. The lines of a span that is not added keep their reasons. So an `outside_selected_span` line may be one that more room would have included.
     - The nearest step header can be an inner step of a composite action, or a header-shaped line that any process printed. It says which such line comes last before the failure line, not which step printed it.
     - A header that a span adds is also an inspector observation. In a log with about 200 observations, it can push a later observation out of the 200 the inspector lists, which the inspection reports as `observations_truncated`.
5. **Fill in the bundle.**
   - **Copied, not inferred:** run, attempt and job metadata, as the API stated them.
   - **`head_sha`** is run metadata, not a checkout claim.
   - **Unresolved or unknown:** checkout and matrix are `unresolved` (`workflow_not_collected`), and runner `os` and `arch` are `unknown`. Runner `labels` are the labels the job requested, as the API listed them, not a description of the machine.
   - **Missing:** the workflow file, manifest and lockfile are `not_collected`.
   - **Collection details:** `received_bytes`, `received_sha256` and `extent` describe the download as the collector measured it. `authentication` says how the job-log API request was made; the download itself never carries a credential.
6. **Check, then write.** The bundle is checked with the v1 validator and for credential pieces, then written. If required metadata does not fit the contract, for example a workflow path outside `.github/workflows/` or a branch name the contract does not allow, no bundle is built and the reason is reported.

## Selection audit

`aftergreen-audit` counts what the line selection does with lines that match known failure patterns. It uses the fixed patterns of the [inspection contract](../contracts/inspection-v0.md) (section 3): GitHub Actions error annotations, npm, Go and pytest failure lines, Python tracebacks, Go panics, `…Error:` lines, timeouts, "N failed" counts, non-zero exit lines and step headers.

- **What it counts.** For each pattern:
  - `lines`: how many lines of the whole log held in memory match, on their cleaned text before redaction, so the total does not depend on the selection. A match that exists only after redaction (a placeholder next to the text that follows it) is not counted, although the inspector, which reads the bundle text, would report it;
  - `included`: how many of those the selection includes with the match still in the bundle text, which the inspector reads;
  - `hidden_by_inline_redaction`: how many are included, but inline redaction removed the match;
  - `omitted`: how many it omits, by omission reason.

  `lines` is the sum of the other three. There are two line-number lists, of included lines and of omitted lines with their reasons. Each holds the first 20 line numbers in line order. One flag, `lists_truncated`, says whether either list was cut.
- **What it does not print.** No log text, signed URL or credential, and no name or path from the run: only pattern names, counts, line numbers, hosts, statuses and hashes.
- **What the numbers mean.** Every pattern except step headers is also one of the current producer's selection signals (see the signals above). A step header is included only as a signal itself, as context of a signal, as one of the first 5 or last 20 lines, or at the start of a step span. A matching line of the other patterns is omitted only:
  - by the line, byte or range budget (`line_limit`);
  - by its length: `line_too_long`, or `outside_selected_span` for an over-long line that is not within 3 lines of another signal or among the first 5 or last 20 lines, because an over-long line is never a signal itself;
  - by redaction: `redacted`, or `outside_selected_span` when inline redaction removed the signal.

  The counts show what those cost, not how well the signals were chosen. They measure coverage of these known patterns only. They are not diagnosis accuracy, and not recall of all relevant evidence: a failure can be explained by lines no pattern matches. No percentage is given.
- **A saved bundle.** With `-saved`, the audit also covers that bundle's selection.
  - The saved bundle must be a bundle of the job collected: `RUN_URL` must end in its `/attempts/N`, `-job` must give its job, and the repository and run must match. That is checked before any request, and anything else exits with status 2.
  - The comparison is made only when the bytes just collected are the bytes the bundle was built from: its `received_bytes`, `received_sha256` and `line_count`.
  - The saved selection was made by the producer that wrote the bundle, whose signals may differ from the current producer's, so the signal statement above may not hold for it. Its `hidden_by_inline_redaction` counts included lines whose saved text no longer matches, whatever changed it. Its audit carries its own scope sentence saying so.
  - Otherwise `saved_bundle` has `compared: false` and a reason:
    - `collection_stopped`: no failed job was selected, or the report was withheld;
    - `log_not_obtained`: no log bytes were obtained, or, without the credential, the log was not requested;
    - `log_differs`: other bytes;
    - `saved_log_missing`: the saved bundle has no job log;
    - `saved_bundle_invalid`.
- **The requests.** They are the requests of one `aftergreen-collect` run, under the same limits and host policy, with the credential (with `-auth gh`) on the job-log request only.
- **Exit status:** 0 for an audit (and, with `-saved`, a comparison); 3 when a saved bundle was given but not compared; 1 when no audit was produced; 2 for invalid arguments, before any request. Under `go run`, an exit status other than 0 is reported as 1, with Go printing `exit status N`. Build the command, as the README shows, to see its own exit status.

## Baseline candidates

`aftergreen-candidates` lists earlier runs that a person could review as the passing baseline for one failed job. It never chooses one: `baseline_chosen` is always `false`.

1. **The failed side.** Steps 1 to 4 of [a collection](#what-a-collection-does), all unauthenticated, with the same checks: a public repository, a completed `push` attempt with conclusion `failure`, and the single failed job or the one named by `-job`. When several jobs failed, the preview lists their IDs, but not their names; `aftergreen-probe` shows those. If the attempt has no workflow ID, no usable `head_branch`, no `created_at` or `run_started_at` timestamp, or the job has no name, the preview stops (`failed_run_incomplete`) before searching.
2. **One search.** `GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs` with `branch` set to the failed attempt's `head_branch`, `event=push`, `status=success`, `created=<` the failed run's `created_at`, `exclude_pull_requests=true` and `per_page=5`. GitHub documents that such filtered searches return at most 1,000 runs. It does not document their order, so the five listed are not known to be the most recent. Every listed run must state `"private": false`; otherwise the preview stops and reports none of them. A run listed twice is shown once.
3. **Run checks**, made on the search's description of each run. The filters are not trusted, so each is checked again:

   | Check | Passes when |
   | --- | --- |
   | `same_repository` | the repository ID and name (in any letter case), and the head repository's ID, are the failed run's |
   | `same_workflow_id` | the workflow ID is the failed run's |
   | `push_event` | the event is `push` |
   | `completed_with_success` | the status is `completed` and the conclusion `success` |
   | `same_branch_name` | `head_branch` is exactly the failed attempt's |
   | `created_before_failed_run` | `created_at` is strictly before the failed run's, cut to whole seconds |
   | `attempt_started_before_failed_attempt` | `run_started_at` of the listed attempt is strictly before the failed attempt's |

   A value the search does not give makes its check `unknown`, not `fail`: a missing repository, head repository, workflow ID, event, status, conclusion, branch or timestamp. `head_branch` is compared as a name; whether it names a branch or a tag is not checked.

   GitHub does not document which attempt a listed run describes. The preview takes the attempt number (`run_attempt`) and `run_started_at` that the search gives, and reads that attempt's jobs. A run whose listed attempt is not 1 is a rerun. When the failed attempt is itself a rerun, every time check compares with that attempt's `run_started_at`, which is later than the start of the run's first attempt, and a note says so.
4. **Job checks**, only for a run whose run checks all passed. Its jobs are listed from the attempt-specific route, up to 3 pages of 100, and names are compared exactly, in memory:

   | Check | Passes when |
   | --- | --- |
   | `one_job_with_same_name` | exactly one job in a complete list has the failed job's name |
   | `job_succeeded` | that job's conclusion is `success`; a missing conclusion is `unknown` |
   | `job_timeline_coherent` | its status is `completed`, and the listed attempt's `run_started_at` ≤ its `started_at` ≤ its `completed_at` |
   | `job_completed_before_failed_attempt_started` | its `completed_at` is strictly before the failed attempt's `run_started_at`, and the failed job's times place it within that attempt |

   `job_timeline_coherent` never fails. A missing or contradictory status or time makes it `unknown`, with a reason that names what the data shows, such as `job_status_missing`, `job_status_not_completed`, `started_at_missing`, `completed_at_missing`, `job_started_before_listed_attempt` or `job_completed_before_started`. In a rerun attempt, a job that started before its listed attempt may have been carried over from an earlier attempt. A first attempt has no earlier attempt. Either way, the preview does not establish why.

   When a single job with the name is found, a `completed_at` at or after the failed attempt's start fails `job_completed_before_failed_attempt_started`, whatever the job's status, conclusion or timeline.

   The failed attempt's start is shown to bound the failure only if the failed job's times place it within that attempt. Otherwise a completion before the attempt's start is `unknown`, and a note says so; a later completion still fails. The reasons:
   - `failed_job_started_at_missing`;
   - `failed_job_started_before_failed_attempt`: the failed job's `started_at` is earlier than its attempt's `run_started_at`;
   - `failed_job_completed_before_started`: its `completed_at` is earlier than its `started_at`.

   So a `candidate` has one job with the failed job's name, and that job:
   - is completed;
   - succeeded;
   - started at or after its listed attempt's start, and did not complete before starting;
   - completed before the failed attempt started, which the failed job's times show to bound the failure.

   Several jobs with that name make `one_job_with_same_name` `unknown`, and their IDs are listed, at most 10. So does a list cut by the page limit. A missing job is `fail` in a first attempt's complete list, but `unknown` in a rerun attempt's list, which is not known to include the jobs that were not rerun.

   The name must first single out the failed job in its own attempt. `failed.same_name_jobs` counts the failed attempt's jobs with that name. If it is more than 1 (`failed_job_name_not_unique`), or the failed attempt's job list is incomplete (`failed_job_list_partial`, possible with `-job`), every run's `one_job_with_same_name` is `unknown`, and no job list is read.

   A job list that holds a job of another run or attempt (`job_list_other_run_or_attempt`), or that is malformed (`job_list_invalid`), makes that run `unknown`, and the preview goes on to the next run.
5. **Results.** A check is `pass`, `fail`, `unknown` when the data could not establish it, or `not_checked`. A result other than `pass` has a fixed reason, such as `not_earlier`, `run_started_at_missing`, `job_list_partial`, `run_checks_not_all_passed`, `no_single_job` or `preview_stopped`. A run is `not_candidate` when any check failed, `unknown` when none failed but one did not pass, and `candidate` when every check passed.
6. **Facts, shown and not checked:**
   - whether `head_sha` is the failed run's. The SHA, and this fact, are shown only for a run whose `created_before_failed_run` passed; for any other run the fact is `unknown`. The commit of a later run may be the failure's repair, which a later comparison must not see as evidence. Such a run is still listed by its run ID, with its times and run checks, and its commit can be looked up from that ID;
   - whether the two jobs requested the same runner labels, compared as sets. These are the labels the jobs asked for, not a description of the machines: the same label can name different runner images at different times;
   - `matrix: unresolved`;
   - `job_identity: not_established`.

What `candidate` means: every check above passed, and nothing more. It is not a finding that the run is comparable.

- A job with the same name in the same workflow may be defined differently. The workflow file is not read, and the two commits may hold different versions of it.
- These API responses carry no matrix values. A job name that looks like a matrix name is compared as plain text.
- `head_sha` is run metadata. Which commit each job checked out, and whether one commit is an ancestor of the other, are not established.
- The times are the API's. A job with conclusion `success` does not show that any test ran.
- **Rerun job lists are not documented.** GitHub does not say what a rerun attempt's job list holds: whether jobs that were not rerun are listed, under which `run_attempt`, or with which times. The preview treats these cases as `unknown`, without guessing what GitHub did:
  - a job of another attempt in the list;
  - a missing job in a rerun attempt;
  - a job that started before its listed attempt.

  One case cannot be told apart. A job that was not rerun may be listed under the rerun attempt, with that attempt's `run_attempt` or none, and with times inside it. It then looks like a rerun job and can pass.

  The same holds on the failed side. A failed job listed that way under a rerun failed attempt makes the attempt's start look like a bound on the failure, although the job may have failed earlier. A run created after the failed run still cannot pass, because `created_before_failed_run` is checked as well. Whether GitHub ever lists jobs that way is not established.
- **The search cuts off at whole seconds.** The search asks for runs created before the failed run's `created_at`, cut to whole seconds. Each run's `created_at` must be strictly earlier than that same cutoff. So a run created in the same second as the failed run is never a candidate, even if it was created first. Whether GitHub applies the time of day in the `created` filter at all is not established. If it applied only the date, runs from earlier on the same day would not be listed. Either way, the local check keeps a later run from passing.
- No log, workflow file, commit or diff is read, and no cause of the failure is inferred.

**What it prints.** IDs, timestamps re-formatted in UTC, counts, the fixed check names, results and reasons, the requests made, and the owner and repository names of the URL, as validated. The search's request is recorded with a placeholder for the branch name, which is sent to GitHub but not printed. `search.total_count` is absent unless GitHub reported it. A stop names the condition that failed, not GitHub's value: for example "the event is not push", never the event itself. The preview never prints a job, step, workflow or branch name, a path, a runner label, a commit message, an author name or e-mail address, a raw response or log text.

**Limits.** The [limits of a collection](#limits) apply. The preview needs at most 22 requests, `GET /rate_limit` included: the run, the attempt, 3 job pages, the search and 3 job pages for each of 5 runs. It stops before the run request unless 21 unauthenticated core requests remain. It stops at the first rate limit, budget limit or error, and never retries. A stop while job lists are being read leaves the job checks of the runs not yet read `not_checked` (`preview_stopped`).

**Exit status:** 0 for a complete preview, with or without a candidate; 1 when it stopped or is incomplete; 2 for invalid arguments, before any request. Under `go run`, 2 is reported as 1, as for `aftergreen-audit`.

## Baseline capture

`aftergreen-baseline` captures one successful job, which a person pinned, as a provisional baseline for one failed job, which they also pinned. Both run URLs must name their attempt, and both jobs must be given. Nothing is chosen, searched or ranked. A successful job is never written as bundle v1, which holds failed jobs only; it is written as a [success artifact v0](../contracts/success-v0.md).

Before any request, `FILE` must not exist, and its directory must exist and allow a file to be created and hard-linked there: a probe file and a link to it are created and removed. If either cannot be removed, the command stops. Its message on stderr is fixed text: it says that their names start with a dot and the name of `FILE`, followed by `.probe-`, and does not print them.

1. **Read both pins again**, without a credential: `GET /rate_limit`, then for each run the run, the pinned attempt and its attempt-specific job list.
   - Both responses for each run must state `"private": false`, and the identities must be the pinned ones.
   - Each job list must be complete: up to 3 pages of 100.
   - The pinned job must be in its list.

   Otherwise the capture stops before the pairing.
2. **Check the pair.** Each check is `pass`, `fail` or `unknown`, and the report lists them all. Any result other than `pass` stops the capture, and then no credential is obtained and no log is requested. In order:
   - the same repository (ID and name), the same workflow ID, `push` events and the same branch name;
   - the failed attempt completed with `failure`, the successful attempt with `success`;
   - the failed job's conclusion is `failure`; the successful job's status is `completed` and its conclusion `success`; both state their pinned attempt;
   - both jobs have a name, the two names are equal, and each occurs once in its own complete job list. A job without a name makes these checks `unknown`;
   - each job ran within its attempt: the attempt's start ≤ the job's start ≤ its completion;
   - the successful run was created before the failed run (whole seconds), its attempt started before the failed attempt, and its job completed before the failed attempt started;
   - every listed job of the successful attempt, the pinned one included, states the pinned run and attempt and the status `completed`, and ran within the attempt and before the failed attempt started: the attempt's start ≤ the job's start ≤ its completion, which is before the failed attempt's start. It fails for a job of another run or attempt, a status other than `completed`, or a violated comparison between two present times: the attempt's start and the job's start, the job's start and its completion, or its completion and the failed attempt's start. A fail wins over a missing value. Otherwise, any missing value makes it `unknown`, even when the times that are present contradict each other in some other way: such a job may not have finished. The reason given is the first failing job's, in list order, or else the first reason of the first job with missing data.
3. **Record what is known about the whole run's completion,** without calling it one. The API reports no completion time for a run, so `run_completion` is always `unresolved`. It records:
   - how many jobs were listed and how many completed: status `completed` and a completion time. An artifact is written only when the two are equal;
   - the latest of those completions;
   - the attempt's `updated_at`.

   Neither timestamp is a completion time, and every listed job passing the check above does not establish one either. The artifact is `provisional`, never comparable.
4. **Check the artifact's metadata,** still before any credential. The artifact is built with a job log that holds no line and checked with the success validator: the fixed timestamp form, the name and path patterns, and the timeline of the contract's section 6, which also requires each run to be created no later than its attempt started. Metadata that a success artifact cannot hold stops the capture with `metadata_not_representable`. Timestamps are taken as GitHub gave them and never re-formatted for the artifact, so one in another form, such as with fractions of a second, stops it too.
5. **Download the successful job's log,** only now. With `-auth gh`, the credential is obtained at this step and sent only on the job-log request, as in a collection. The download is limited to 2 MiB and held in memory. A log that is not received completely (`log_limit`, `unframed_body`, a cut transfer) or not received at all stops the capture.
6. **Build the artifact.** The log is numbered, cleaned and redacted as in [From log to bundle](#from-log-to-bundle), and selected by rule `aftergreen.success-selection.1`, which suits a passing log: a passing log has no failure to center on, so the rule keeps the job's structure. Candidates, in this order:
   - every step header (a line whose text, after an optional timestamp, starts with `##[group]Run` and a space);
   - the 3 lines after each step header;
   - the first 40 and last 20 lines: the job's setup and its end.

   Admission, budgets, limits and omission reasons are those of a bundle. The rule uses no error signal and adds no step span.
7. **Check, then write.** The artifact is checked with the success validator and for any 12-character piece of the credential. It is written to a temporary file in `FILE`'s directory with mode 0600, synced, and linked to `FILE`, which fails rather than overwrite an existing file. The directory is then synced, as a best effort.
   - A failed check stops the capture at stage `artifact`, before any file is written.
   - A failed write removes the temporary file and leaves no artifact. The report's outcome is then `stopped`, at stage `write`.
   - A temporary file that cannot be removed is reported on stderr and noted in the report, in fixed text that does not print its name. Its name starts with a dot and the name of `-out`, followed by `.tmp-`; a probe file's, by `.probe-`. It holds some or all of the redacted artifact. A process killed during the write can leave one too, and a process killed during the probe can leave the empty probe files.

**What it prints.** The capture report, which holds:
- the IDs, and the owner and repository name as given in the URLs: they appear in `failed`, `baseline` and each request's route;
- timestamps, re-formatted from their parsed values, and empty when GitHub's value is not an RFC 3339 timestamp;
- the check results and counts;
- the log's received bytes, line count and SHA-256;
- the artifact's evidence digest and its included and omitted counts;
- the requests.

The baseline's `head_sha` is printed only when its run was shown to be created before the failed run: a later run's commit may be the repair of the failure. No log text, and no job, step, workflow or branch name, is printed. The artifact itself holds the selected, redacted lines and the names: keep it outside version control.

**Limits.** Those of a collection. A capture makes at most 13 requests, `GET /rate_limit` included: 5 for each run (the run, the attempt, up to 3 job pages), the job-log link and the download. It stops before the first run request unless 10 unauthenticated core requests remain, or 11 without `-auth gh`.

**What it does not establish.**
- that the two runs are comparable;
- that the whole successful run finished before the failed run started;
- which commit either job checked out;
- the matrix;
- whether one commit is an ancestor of the other.

A matching job name does not establish the same job, and the artifact is not a comparison. Names are compared exactly, so a matrix job whose name includes its matrix values, such as a runtime version, cannot be paired with a job of another value.

**Comparing it with the failed bundle.** `aftergreen-pair` ([contract](../contracts/pair-comparison-v0.md)) compares an artifact with a v1 bundle of its failed job, offline. It validates both, and checks that the artifact's `failed_reference` names the bundle's repository, run, attempt, job and attempt start. Its result is always indeterminate.

## Source context

`aftergreen-source` adds source files to a failed bundle and the success artifact captured for it. It never changes either document.

**What the files are.** Each file is read at its run's head commit, which is run metadata. A run's head SHA does not prove what its job checked out: a job can check out another commit or repository, several or none, and can change files before using them. The supplement says so in its first statement, and it never calls a difference the cause of the failure. It does not show that the workflow file it read is the definition the run used, and it reads no reusable workflow or action.

**Before any request:**

- `GODEBUG` must not turn on Go's HTTP/2 debug logging, which could print response bytes to stderr;
- the two inputs are validated and paired exactly as `aftergreen-pair` does, with the same refusals, and a repository named `.` or `..` is refused;
- the manifest and lockfile paths must be relative, with 1 to 8 segments of letters, digits and `._@+-`, ending in `package.json` and `package-lock.json`;
- the request plan itself is checked again inside the exported `github.FetchSources`, so a caller other than the command gets the same check: one repository by a valid owner and name, the failed then the baseline side with 40-hex commits, a workflow path under `.github/workflows/`, and the same valid manifest and lockfile paths on both sides. Otherwise it stops at stage `input` with `invalid_spec`, and nothing is requested;
- `FILE` must lie under a directory named `imports` after symbolic links are resolved, must not exist, and its directory must allow a file of that name to be created and hard-linked there. The command does not consult git; this repository ignores `imports/`.

**The requests,** unauthenticated `GET`s to `https://api.github.com` only, with no redirect followed:

1. `GET /rate_limit`, which does not count, to check that the allowance covers the most requests the supplement can still make.
2. The repository by the bundle's owner and name. Its ID must be the bundle's repository ID, and it must be public.
3. For each run in turn, its head commit (`git/commits`). The response must name that commit, and gives its root directory. When the commit is not available, that run's files are `revision_unavailable`.
4. Then that run's files: each path is walked one directory at a time (`git/trees`, never recursive), then the file is read (`git/blobs`). A commit, directory or file already received is not requested again.

Limits: 30 requests, 1 MiB per response, 512 KiB per file, 8 MiB in total, 15 seconds per request and 90 seconds overall. For two different commits, a workflow under `.github/workflows/` and npm files at the repository root, the supplement needs at most 15 requests after the rate-limit check; fewer when the commits share directories or files.

**Checks.** Every directory listing must hash to its Git ID, and every file's bytes must hash to its blob ID. A truncated listing cannot be checked, so a path through one is `tree_truncated`. The link from the commit to its root directory is taken from GitHub's reply.

- A reply for another commit, directory or file, or for another or a private repository, stops the supplement, and nothing is written. So do an interrupt and a supplement that would exceed 2 MiB.
- A rate limit, a request or byte limit, or a timeout stops it too. The supplement is then written as `incomplete`, and every file not yet read is `not_fetched`.

**When a file is not a plain file.** A path that does not exist, passes through a symbolic link or a submodule, or ends at a link, a submodule or a directory is recorded as such. So is a file over 512 KiB, which is not read, and an encoding the supplement does not read. Nothing else is tried in its place.

**The differences** run from the baseline, the earlier passing run, to the failed run:

- **The workflow**, line by line, by one fixed longest-common-subsequence rule, so the same files always give the same result. Each changed line cites its line number on its own side, and the SHA-256 of a line that is kept whole and unchanged.
  - When a side's layout is recognized, each changed line also names its job, step number and key.
  - The steps that changed are listed with their names, `id` and `uses` values.
  - Line endings and a byte-order mark do not move lines.
- **The manifest:** changed entries of `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies`. Repeated names count as JavaScript's `JSON.parse` counts them.
- **The lockfile:** changed `packages` entries of `package-lock.json` versions 2 and 3, by `version`, `resolved`, `integrity` and `link`.

Each comparison counts everything, and lists up to a fixed number of entries. It also says whether the two files' bytes are equal (`same_bytes`), because files can differ where no listed difference shows: in line endings, or in manifest fields outside the dependency sections.

**What is kept.** The fetched bytes stay in memory. The supplement keeps each file's Git ID, SHA-256, size and line count, and the text of the changed lines and entries only.

- That text is cleaned and redacted with rule set `aftergreen.redaction.1`, as a log line is, and a private-key block across lines is withheld whole.
- A dependency name or value, or a step's name, `id` or `uses`, on a line that redaction changed is withheld whole. A rule can catch a secret by the name it is assigned to, as in `"api_token": "…"`, which the value alone does not show. Harmless names can trigger it too: an entry named `js-tokens` or `jsonwebtoken` is withheld.
- A cited line's SHA-256 is given only when the line is kept whole and unchanged, so a line digest cannot confirm a guessed secret. Each file's own SHA-256 and Git ID still describe the whole file, which anyone can read while the commit is public.

Redaction cannot guarantee that the text is free of secrets, so the file is written with mode 0600, to a temporary file first and then linked to `FILE`. A temporary or probe file that cannot be removed is reported on stderr in fixed text, without its name, which starts with a dot and the name of `FILE`. Stdout gets a summary with statuses, counts, digests and commit SHAs. It holds no path, name, job, step, key or value.

**The check.** `-check` reads a supplement and the two inputs, without a network. It reports the first problem among:

- a supplement that is too large or not valid, including file entries that do not fit their status and comparisons that do not follow from their files;
- a refused pair;
- an input that differs;
- another head commit;
- a citation outside its file;
- bytes that are not the canonical encoding.

The cited text itself can be checked only against the files, for example with `git show HEAD_SHA:PATH` in a clone.

## Retrieval

`aftergreen-retrieve` ranks evidence for one investigation question ([contract v0](../contracts/retrieval-v0.md); [v1](../contracts/retrieval-v1.md) with `-schema aftergreen.retrieval.v1`). It reads three files and makes no request: a failed bundle v1, the success artifact captured for it, and a source context supplement. No model is called.

**Inputs.** The bundle and the artifact are validated and paired as `aftergreen-pair` does, with the same refusals. The supplement must pass the `aftergreen-source -check` check against both; otherwise the view is refused as `supplement_rejected`, with the check's code. The question must be at most 512 bytes of UTF-8 with no control character, giving 1 to 64 distinct words. `-k` is 1 to 50, and 10 by default.

**What is indexed.** Only the included log lines of the bundle and the artifact, and the supplement's kept, changed workflow lines and changed manifest and lockfile entries:

- A passage holds at most 8 adjacent original lines of one source, or one changed entry of one side.
- An omitted, withheld, unlisted or missing line ends a passage, so no passage crosses one and no line is filled in.
- An entry's indexed text is its kept strings: the section, name and value of a manifest entry, or the path, version, resolved URL and integrity of a lockfile entry. A withheld string is shown as withheld and is not indexed.

**Ranking.** A word is a lower-case run of 2 to 64 letters or digits. A log line's leading timestamp and every redaction marker are dropped first. A marker has the form the redaction rules write, `[REDACTED:` and a rule name such as `url-query`, then `]`. A job can print that form itself, and it is treated the same way. Passages are ranked by BM25 with k1 = 1.2 and b = 0.75. Scores are rounded to 6 decimal places, and ties are broken by input, side, source kind, first line and passage order. Only passages with a score above 0, which needs a word in common with the question, are listed. A score measures shared words, weighted by how rare they are. It is not a probability, a diagnosis or a cause.

Scores are computed in double precision in a fixed order, and the ranker's own products are kept from being fused. Go's logarithm can still differ in its last bit between processor architectures. So, rarely, a score at a rounding boundary differs by 0.000001, and a view built on one architecture can fail `-check` on another.

**Cards.** Each card names its input, side and source, the file path for a source passage, and the original line span. It copies its lines or its entry. Its coverage states what it cannot show:

- **log card:**
  - the log's extent;
  - what lies before and after it: the start or end of the log, more included lines, lines not received, or an omission with its reason and size;
  - whether a line holds a redaction marker;
  - whether its last line may be cut.
- **source card:**
  - that it is run-head source context;
  - for workflow lines: what lies next to them (the start or end of the file, a withheld line, more changed lines, or lines not listed), whether a line holds a redaction marker, and whether the supplement lists every changed line;
  - for an entry, that only the entry's fields are shown.

The view also names its inputs' evidence class (`simulated` or `collected_public`) and the number of requests the supplement records. It gives each source's state: a log's status and extent, or a source file's comparison status and reason and that side's file status. A row with no passages therefore shows when its log is missing or its file was not compared. A compared file can still give none: when it has no changed line on that side, as when the two files are the same, or when its changed lines are all withheld or give no word.

Every view holds four fixed statements:

- scores are retrieval relevance, not probabilities, diagnoses or causes;
- omitted and withheld lines are never shown or crossed;
- source passages are the supplement's record of files at each run's head commit, not checkout evidence;
- the baseline is provisional, and the runs are not shown to be comparable.

**Contract v1** (`-schema aftergreen.retrieval.v1`; the default stays v0). The view ranks exactly as v0 does, with the same cards in the same order.
- It also names the question's function words: a fixed list of 206 English words of closed classes, such as "the", "what" and "with".
- It counts the matched passages that share any other word with the question (`content_matched`). When that count is 0 although some passage matched, every match shares only function words: the inputs gave no matching evidence beyond common words.
- A passage that shares only function words is still listed; nothing is removed. A coincidental shared word, such as "version" in a question about a website, still counts as another word.
- The view holds a fifth statement, and its summary is `aftergreen.retrieval-summary.v1`, which adds the two counts and no word. `-check` rebuilds a view in the version it names, prints that version and takes no `-schema`.

**Output.** The view holds copied log and source text, and the question:

- `FILE` must lie under a directory named `imports` after symbolic links are resolved, and must not exist.
- It is written with mode 0600 through a temporary file linked into place, as `aftergreen-source` writes, and a view over 4 MiB is refused (`view_too_large`).
- Once the inputs are read, an interrupt (SIGINT or SIGTERM) is caught. Before the write it writes nothing. During the write it lets the write finish and remove its temporary file.
- While the output directory is checked and the inputs are read, an interrupt ends the command at once, by the signal, so a read that blocks can still be stopped. Nothing has been written, but an interrupt during the check of the directory can leave its two empty probe files, whose names start with a dot and the name of `FILE`, followed by `.probe-`.
- A killed process, or another signal, can still leave the temporary file, whose name starts with a dot and the name of `FILE`.
- Stdout gets a summary: the statements, the view's SHA-256 and size, each source's state and counts, and each card's rank, score, input, side, source and line span. It holds no question text, word, path, line text or entry field.
- Error messages are fixed text. The question is a command-line argument, so it can appear in shell history and the process list.

**The check.** `-check VIEW` rebuilds the view from the three inputs and the view's own question and `k`, and compares the bytes. A difference is reported as `view_mismatch`, with a pointer to the first member that differs, such as `/cards/0/lines`. The pointer names only members that the contract defines. An edited line, a moved span, a changed score or coverage, an added or dropped card, and a rewritten statement are all reported this way. A view whose own question or `k` is not valid is reported as `view_invalid`. The check shows only that a view follows from the inputs it is given, not that those inputs are genuine.

**Evaluation.** [eval/retrieval](../eval/retrieval/README.md) measures the ranking on three synthetic cases. Their spans were labeled by the coding agent that wrote the ranker, not by a person. It is small and synthetic, and does not measure diagnosis or real-world accuracy. With `-matches`, the evaluator also checks what v0 and v1 views say for 47 questions with and without useful evidence in the same cases; that checks the specified behaviour on questions the agent chose, not a benefit.

## Limitations

- **Redaction is rule-based.**
  - It finds what its rules match and nothing else. A secret with no recognizable shape or context, such as a bare password, a base64 blob or a split string, passes through. It does not stop a log written on purpose to evade it.
  - GitHub masks registered secrets as `***` before the log is stored. That covers only secrets registered with GitHub.
  - Treat a bundle as sanitized, not as secret-free.
- **Withholding is conservative.** A coloured line, or a line with `\"`, that matches any rule is dropped whole. The `url-query` and `email` rules also hit harmless URLs and addresses. The summary counts omitted lines by reason. A withheld line also keeps its step's span out.
- **A success artifact keeps more ordinary lines.** The success selection keeps the first 40 lines, where a bundle keeps 5; these usually describe the runner, its image and the token's permissions. It also keeps the 3 lines after every step header, which usually hold the step's script, `with:` inputs or `env:` values. Redaction treats them like any other line, so a value its rules do not recognize, such as a webhook URL with the secret in its path, stays in the artifact.
- **Step spans include ordinary lines.** A span can add up to 475 lines that match no signal, including the failing step's printed script and its `env:` and `with:` values. Redaction treats them like any other line. So a bundle can hold values that the rules do not recognize, such as a webhook URL with the secret in its path, or a password passed as a command-line flag.
- **Selection is keyword-based.** The lines that explain a failure may not be selected. Step headers are not selection signals. A step header can be cited for a failure line only when its whole step span fits. A long step, a withheld or over-long line in the step, or a crowded log leaves the step undetermined. When a header is cited, it is only the nearest earlier header-shaped line, which does not prove that this step printed the line.
- **Cut logs.** A log over 2 MiB loses its end. In a `prefix` or `partial` log, the last line may be cut short.
- **Visibility is read once.** The repository is shown public by the unauthenticated run and attempt responses. The job-log request comes seconds later, and a change of visibility in between would not be noticed.
- **Narrow scope.** One failed job of one public push run. `aftergreen-candidates` lists earlier runs, and `aftergreen-baseline` captures one successful job that a person pinned; nothing chooses a baseline. `aftergreen-pair` compares a success artifact with its failed bundle, offline; its result is always indeterminate. Only `aftergreen-source` reads source files: each run's workflow file and one named manifest and lockfile, at each run's head commit, never into a bundle.
- **Source context is not checkout evidence.** A run's head commit is run metadata. The workflow reading is by indentation, without a YAML parser, so a workflow in another layout gets line differences without job and step names.
- **Retrieval matches words.** BM25 finds only passages that share the question's words, so evidence worded differently can rank low or not be listed. A v1 view says when no passage of the inputs shares more than function words with a question, but a coincidental shared word still lists cards as matches, and evidence that shares only function words with a question is marked as sharing only common words, although it can be the evidence. A view shows only what its inputs include, and never what selection omitted or redaction withheld.
- **Producer claims.** A bundle states what the producer says it collected. Nothing in it proves that it came from GitHub.
- **Tested mostly offline.** Except as recorded in the [README](../README.md), the collector has been exercised only against local mock servers and synthetic fixtures.

## Tests

From the repository root:

```sh
(cd collector && GOTOOLCHAIN=local go test ./...)
```

All tests are offline. They use local TLS mock servers, a refusing test transport and a fake credential source. No test reaches GitHub or runs the real gh.

- `logbundle`:
  - newline, cleaning and redaction tables, using sentinels assembled at run time;
  - private-key blocks, long lines and byte and line limits;
  - a deterministic run of 1,500 random logs built from awkward fragments.
  - step spans: 28 synthetic logs with hand-derived selections and cited step headers, checked through the inspector and its verifier. Also comparisons with spans turned off (only `outside_selected_span` lines may become included), 200 random logs, range pressure, exact limit checks, and the two trade-offs above (an observation pushed out of the inspector's list, and an unrecognized value in an included env block).
  - Negative controls: shifted line numbers, a missing omission, redaction turned off, and v1 output given to the v0 validator.
  - the success selection:
    - a synthetic passing log with hand-derived line fates: step headers, the lines after them, the head and tail, redacted and over-long lines, and an error-shaped line that stays out;
    - the line limit, with later lines admitted first;
    - inputs that must give no artifact: an incomplete log, a job that did not succeed, and contradictory timestamps, each checked by the reason or pointer in its error. The metadata check without a log must give the same error for each refusal that is not about the log.
- `github`:
  - the whole path from mocked API to validated bundle, compared with [a golden bundle](../contracts/cases-v1/valid-producer-fixture.json);
  - credential placement, including negative controls for a credential on a metadata request or the download;
  - baseline candidates: synthetic cases with hand-written expected states, check results, request counts and stops. They cover:
    - a valid earlier run, and runs of another workflow, branch, repository or event;
    - renamed, matrix and same-name jobs, and a failed job whose name is not unique;
    - reruns on either side, and job lists that hold another attempt's jobs;
    - runs that are not earlier, including the same second and fractions of a second;
    - missing or contradictory run metadata, job status, conclusion and job times;
    - job-page, request and rate limits, and a stopped search;
    - invalid input.
  - The preview's output at the most it can request and list stays under 64 KiB and holds no name. Sentinels in the mocked runs' `name`, `path`, `head_branch`, `display_title`, `actor` and `head_commit`, in the jobs' `name`, `labels`, `runner_name`, `workflow_name`, `head_branch`, step names and `status`, and in an unexpected event or conclusion that stops the preview do not reach the output.
  - baseline capture, in synthetic pairs:
    - a valid baseline, with `-auth gh` and without a credential, and an allowance of 10 requests, enough only with `-auth gh`;
    - a table of pairs that must stop. For each, it checks the stop, every check result, the request count, whether the baseline's `head_sha` was printed, that no credential was obtained, no log requested and no artifact returned before the checks passed, and that no sentinel reaches the report. The table covers the next eight items;
    - mismatched identity or outcome: repository, run, visibility, workflow, branch, event, an attempt or job that did not fail or succeed as pinned or did not complete, job name, a name that is not unique, a missing job, on the baseline side and, where it applies, the failed side;
    - an attempt beyond the run's latest, and an attempt response for another attempt;
    - a partial rerun: a job of another attempt, a job that does not state its attempt;
    - contradictory timing on either side, a baseline created in the failed run's second, another job that completed after the failed attempt started, and another job without a completion time;
    - another job that says it is in progress, has an unexpected status, states no status or no attempt, started before its attempt, completed before it started, or has no start time; and a job that completed after the pinned failed attempt started but before that run's later rerun did;
    - jobs without names, and metadata that a success artifact cannot hold, which must stop before the credential;
    - an incomplete job list on either side, and too low an allowance;
    - log access and size failures, an unverifiable end and a missing credential;
    - outside the table: boundary times that must pass (a job that starts with its attempt, completes as it starts, or completes one second before the failed attempt starts), the counts of listed and completed jobs; and that the artifact records the pinned failed attempt when that run has a later rerun;
    - tested directly on the checks: the all-jobs check's reasons and precedence, including a job of another run or attempt, which the job listing already refuses; that checks 16 to 18 compare with the pinned failed attempt, not the run's latest attempt; and their reasons when a start time is missing;
    - redaction and a credential piece in the log;
    - sentinels in the runs' `name`, `path`, `head_branch`, `display_title`, `actor` and `head_commit`, the jobs' `name`, `labels`, `runner_name`, `workflow_name` and `head_branch`, and the log, none of which may reach the report;
    - an `updated_at` that is not a timestamp and a completion time in another form, neither of which may reach the report;
    - invalid input.
- `cmd/aftergreen-baseline`:
  - invalid arguments, and a read-only directory or one without hard links: each refused before the capture;
  - mode 0600, and a stopped capture, which writes nothing even when it returned bytes; a captured outcome without bytes, nil or empty, is reported as `stopped`, at stage `write`;
  - a failed write and a file that appears just before the link: each reported as `stopped`, at stage `write`;
  - a report that cannot be printed after the write, including one printed to a closed pipe by a child process (exit status 3);
  - probe and temporary files that cannot be removed, each reported.

  None of them leaves a partial file at `FILE` or overwrites one.
- `pair`: a synthetic pair with expectations derived by hand:
  - the reference checks, with `created_at` not checkable;
  - every metadata row, both log facts, and every observation and its matches. The matches include lines that differ only in their timestamp or line number, and a failed line whose text the baseline holds only in an omitted line;
  - the counts and their scopes, and the unresolved items and limitations.

  It also covers:
  - refusals for each mismatched reference field, one job ID in both runs, swapped inputs, two documents of one kind, a changed line without a new digest, an empty or non-JSON input and a v0 bundle;
  - a missing failed log, `prefix` and `partial` extents, a cut last line with an exit code, and a cut last line cited only as a baseline match;
  - a failed rerun; another repository name, workflow and labels; another branch and job name; and a redaction difference;
  - near-miss lines that differ in a port, an exit code, letter case or spacing and must not match, and a failed log that omits a step header the baseline holds;
  - omission counts of every reason, unknown runner values, a duration of centuries, and which side's checkout goes where;
  - the bounds on observations and matches, with every listed observation citing 3 matches in the size test, and no input text in the result;
  - verification:
    - the result itself, another pair's result, a changed count, an added or reordered member;
    - member names the result schema does not define for that object, which the pointer never names: secret-named and token-shaped ones at the top level, at the end, nested and among the marker and omission counts, and a name defined only for another kind of object;
    - pointers to known names: reordered, repeated and missing members, a member added where the result has none, and counts keyed by a marker name or an omission reason;
    - another encoding, a number written another way, a repeated member, a string escape, an extra newline and bytes after the document;
    - deep nesting, a non-JSON or too large result, and swapped inputs;
  - the stored cases of `contracts/cases-pair-comparison-v0/`.
- `cmd/aftergreen-pair`:
  - invalid arguments, an empty `-verify` value, and flag errors that print only the usage line;
  - the stored result printed byte for byte;
  - refusals, including an input over the size limit;
  - verification, forged member names (including token-shaped ones) kept off stdout and stderr with the pointer at the enclosing object, and unreadable files.
- `github`, the source requests, against a mocked repository whose Git IDs are computed by functions checked against IDs that `git` itself computed:
  - the whole path for two commits that share files, with every request made once, no credential or cookie, and the fixed headers;
  - a symbolic link at the end and on the way, a submodule on the way, a directory, missing paths, a file where a directory was needed, a file over the limit and one at it, an executable file, another mode, another encoding, and truncated listings with and without the entry;
  - replies that must stop everything: another commit, a directory listing or file that does not hash to its ID, a listing naming another tree, a file of another size or not in base64, another or a private repository, and a moved repository or redirected tree;
  - HTTP/2 debug logging, which stops everything before any request;
  - stops that leave a partial supplement: a rate limit, too little allowance, an unavailable commit (404 and 409), the request limit and a reply over the limit.
- `logbundle`: kept text for other documents, with the same numbering, cleaning, redaction and withholding as a log.
- `source`: expectations derived by hand from the contract's rules:
  - the edit script and its hunks, including the tie rule;
  - the workflow's contexts and steps, and every rule that leaves a layout unrecognized;
  - workflow, manifest and lockfile differences with their line citations;
  - line endings, a byte-order mark and Latin-1 text;
  - redaction of kept text, a private-key block, credentials in a dependency URL, a value assigned to a secret-shaped name, a value on a later line than its name, and no digest for a redacted line;
  - step keys that two builds give alike, and `same_bytes` when only line endings or other manifest fields differ;
  - the listing limits;
  - the binding to both inputs' digests, head commits and root directories, which two builds reproduce byte for byte;
  - the offline check's codes, including another baseline, another head commit, a citation past the end of a file, a changed statement and a compact encoding, and supplements whose files, comparisons, lists or notes do not fit together;
  - a fetch made for other commits or paths, which is not built;
  - negative controls for citations: a citation moved to another line, and the files of another revision, fail `VerifySources`.

  It also runs the 15 cases of `contracts/cases-source-context-v0/`, whose expected files `check.py` recomputes as a second implementation of the contract.
- `cmd/aftergreen-source`, with the requests replaced by invented sources:
  - invalid arguments and paths, including `.env` and a path outside the repository;
  - an output outside `imports`, an existing file and a missing directory, all refused before any request;
  - refused inputs, which request nothing;
  - stops that write nothing;
  - a written supplement: mode 0600, nothing else left in the directory, and no source text or path on stdout;
  - a symbolic link out of `imports`, refused before any request; an incomplete fetch, which is written; an interrupt and a supplement over 2 MiB, which write nothing; and a summary that cannot be printed (exit status 3);
  - `-check` on the written file and against another baseline.
- `github`, the request plan: 19 plans that `FetchSources` must refuse before any request, with stop `invalid_spec` at stage `input` and no request to the mock server. They are: no owner, or one with a slash; a repository named `.` or `..`, or with a query; no repository ID; one side, or the sides swapped; a short or upper-case commit; the roles out of order; a missing or misplaced workflow path; a manifest outside the repository or under `.git`, and a lockfile under `.`; another file such as `.env`; paths that differ between the sides; and a fourth file.
- `privatefile`: a write under `imports` (mode 0600, nothing else left), refusals outside `imports`, for a missing directory and for a symbolic link out of `imports`, and a cleanup failure whose message names neither the file nor its directory. Removal failures are injected into `Write` and `Target`: the output is still written whole, and each leftover is reported once, in fixed text.
- `cmd/aftergreen-baseline`: the probe and temporary-file leftovers are reported without printing the file name or `-out`.
- `source`: every plan that `Spec` makes for a stored pair that binds passes `github.ValidSourceSpec`, without npm paths, with root paths and with nested ones.
- `retrieve`: expectations worked out from the contract, not taken from the code's output:
  - words, question checks, timestamps, and which bracketed text is a redaction marker;
  - passages and their edges in a log with omissions, and a log card between two omitted ranges with an inline redaction;
  - workflow cards next to a withheld block, at a file's first and last lines, continuing one another, and from a listing over its limit; and entry cards with their fields and coverage;
  - BM25 scores checked against values computed separately by a script, and every tie-break, including passage order for two entries on one line;
  - a view of a synthetic pair whose first card is the failed log's error passage, with its inputs' evidence class and every source's state;
  - no passage that crosses a gap, and no withheld or redacted text in the index;
  - refusals for swapped inputs, another baseline, a supplement for other inputs, a question with a control character and an invalid `k`;
  - forged views, each reported by `Check` with its pointer: edited lines, spans, scores, coverage, rank, a dropped card, ranking and input bindings, the evidence class, a source's state and a statement; and views without `k`, with `k` over the limit or with an invalid question, reported as `view_invalid`;
  - a view with a missing failed log, whose row says so; a supplement's request count, 0 and 2; and that every redaction rule's marker fits the form the tokenizer drops;
  - a summary that holds no question text, word, path or line text;
  - contract v1: its list equals the contract's; both new members are always written, in place; for every agreement, demo and evaluation question and k = 1, 10 and 50, the v1 view without its members and fifth statement is the v0 view byte for byte; `content_matched` counts unlisted passages too and does not depend on `k`; `Check` reports each forged v1 member, either version relabelled, and an unknown version; summary v1 holds counts only; and the categories of `eval/retrieval/matches.json` that are defined by shared words hold, before anything is ranked; and no demo question's v1 view shares only function words.

  It also builds the inputs of `eval/retrieval/` with the producers, and fails if a stored input differs. It builds the web prototype's nine demo views from them for the demo's own questions, checks each with `Check`, and fails if a stored view differs, if a demo question is an evaluation question, or if a diagnosis name appears in a demo view. It fails if the web prototype's synthetic example (`web/src/lib/examples/`) differs from those inputs or holds any other file, and if the agreement set there (the SHA-256 of the view built for each of 177 questions, 9 of which share no word with their case) differs from what this package builds, or lacks a question cut at k, one of 64 words or one of exactly 512 bytes.
- `cmd/aftergreen-retrieve`: invalid arguments that print only the usage line, including `-schema` with `-check` and an unknown version; a v1 view and summary v1, which `-check` accepts and names as v1; a written view (mode 0600, nothing else left, no evidence text on stdout) that `-check` accepts, and a forged one it reports; a second run that will not overwrite; refusals that write nothing; an output outside `imports`; unreadable files, whose names are not printed; a real SIGINT before the write, which writes nothing; and a summary that cannot be printed, through a failing writer and a closed pipe in a child process (exit status 3, with the view written). A `-check` result that cannot be printed, for a view that checks and for one with a forged card line, gives exit status 1 and a fixed message.
- `cmd/aftergreen-wasm`, run natively: it gives the stored demo views; with version v1 it gives `BuildV1`'s bytes and its refusals in summary v1, and any other version is refused as `build_failed`; it refuses what `aftergreen-retrieve` refuses, with the same codes, including a tab, ill-formed UTF-8, 65 words and a repository name the supplement cannot use; it ranks questions of 64 words, of 512 bytes, and with a 64-character word; `bound` cuts an input one byte past the command's limit, and the command's refusal follows; a recovered panic gives one fixed refusal that does not repeat it; a question with no shared word gives a view with no card; and 300 mutated inputs give a view or a refusal, with no panic recovered, and no refusal repeats the input. The WebAssembly build itself is checked against native Go by `web/src/lib/wasm.test.ts`.
- `cmd/aftergreen-retrieval-eval`: the stored report and the stored matches report are current, and every forgery kind, of v0 and of v1's members, was tried and detected; label files that `-matches` must refuse before ranking; the rankings agree with the report; the measures on a view built in the test code; label sets that must be refused (a relevant span over omitted lines, a forbidden span over included lines, a source the input lacks, a diagnosis name in a question or an input, and others); negative cases that fail and are reported with exit status 1, including one whose question lists no card next to its forbidden span, and one with a second span that has no listed neighbour; a gap without included lines on both sides, which is refused; the citation check, which refuses edited lines and entries; and that the product's code never names the label file.

The contracts module checks the success artifact's conformance cases (`contracts/cases-success-v0/`) and that bundles and success artifacts reject each other. The accepted cases' digests were derived by an independent script, which `go test` does not run; run it by hand to check them ([contracts/README.md](../contracts/README.md#success-artifact-cases)).
