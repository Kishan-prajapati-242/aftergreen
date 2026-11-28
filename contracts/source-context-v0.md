# Source context supplement contract v0

Version string `aftergreen.source-context.v0`. This contract is normative. It is implemented by the Go packages `collector/github` (requests) and `collector/source` (everything else) and by the command `aftergreen-source`. The synthetic cases in `cases-source-context-v0/` hold expected results recorded from the Go implementation. A Python script there, `check.py`, recomputes them from the synthetic source files. It is a second implementation of this contract, written by the same author from the same reading of it, and it does not reimplement redaction: it checks the stored results against another implementation, not against the contract itself.

A source context supplement adds files to one failed bundle v1 and the success artifact v0 captured as its baseline. They are read from the repository at each run's head commit:

- each run's workflow file, at the run's `workflow.path`;
- when the user names them, one npm manifest (`package.json`) and one npm lockfile (`package-lock.json`), at the same path on both sides.

It then lists the differences from the baseline's files to the failed run's, citing original line numbers.

- **Run-head source context, not checkout evidence.** The files are read at each run's `head_sha`, which is run metadata. A run's head SHA does not prove what its job checked out. A job can check out another commit or another repository, several or none, and can change files before using them. Nothing in a supplement is job-checkout evidence. The supplement does not verify that the workflow file it read is the definition the run used, and it reads no reusable workflow or action.
- **No cause.** A difference is a fact to investigate. A supplement never says that a difference caused the failure, or that the runs are comparable.
- **Selected text, redacted.** A supplement keeps some source text: the changed workflow lines, the job, step and key names of those lines, the names and values of changed dependency entries, and the names, `uses` and `id` values of changed steps.
  - Each kept string is cleaned and redacted with rule set `aftergreen.redaction.1` (section 5).
  - Redaction is rule-based and cannot guarantee that the text is free of secrets. The command therefore writes the artifact with mode 0600, and only under a directory named `imports`, after symbolic links are resolved. This repository's `.gitignore` excludes `imports/`; the command does not consult git.
- **Raw bytes stay in memory.** The fetched files are never written. A supplement holds each file's Git object ID, SHA-256 digest, size and line count, and only the selected text.
- The bundle, success and pair comparison contracts are unchanged.

## 1. Inputs and refusals

The two inputs are validated and bound exactly as `pair-comparison-v0.md` section 1 describes, with the same refusals and codes, before anything is requested. One refusal is added: a failed bundle whose repository name is `.` or `..`, which its contract allows but which would change the API route, is refused (`repository_name_unusable`).

The requested paths are:

| Role | Path |
| --- | --- |
| `workflow` | each run's own `workflow.path`, which the input contracts restrict to `^\.github/workflows/[A-Za-z0-9._-]{1,100}\.ya?ml$` |
| `manifest` | optional. One path, the same on both sides, whose last segment is `package.json` |
| `lockfile` | optional. One path, the same on both sides, whose last segment is `package-lock.json` |

A manifest or lockfile path has 1 to 8 segments separated by `/`. Each segment matches `[A-Za-z0-9._@+-]{1,100}` and is not `.`, `..` or `.git`. The whole path is at most 256 bytes. Any other path is a usage error, and nothing is requested. No other file is ever requested. When a file is unavailable, the supplement records that fact. It does not try another path.

## 2. Requests

All requests go to `https://api.github.com` and are `GET`. Each carries `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2026-03-10` and a fixed `User-Agent`. No request carries a credential or a cookie. No redirect is followed. Nothing is requested while `GODEBUG` enables Go's HTTP/2 debug logging, which could print response bytes (`unsafe_environment`).

The current REST documentation (checked 2026-11-27, API version 2026-03-10) does not state whether these endpoints need authentication for public repositories.

1. `GET /rate_limit`, which GitHub documents as not counting against the primary rate limit. Its core `remaining` must be at least the most requests this supplement can still make. Otherwise the supplement stops (`rate_limit_low`) before any other request.
2. `GET /repos/{owner}/{repo}`, with the owner and name from the failed bundle's `repository.full_name`. The response's `id` must equal the bundle's `repository.id`, and `private` must be false. Otherwise the supplement stops (`repository_mismatch`, `repository_private`). A redirect, which GitHub sends for a moved repository, stops it too (`unexpected_redirect`).
3. For each side in turn, failed first, its commit: `GET /repos/{owner}/{repo}/git/commits/{head_sha}`. The response's `sha` must equal the requested SHA (`revision_mismatch` otherwise). Its `tree.sha` is the side's root tree. A 404, 409 or 422 gives that side's files the status `revision_unavailable`, and the side's revision `unavailable`.
4. Then that side's requested files, in role order. Each path is walked from the root tree, one `GET /repos/{owner}/{repo}/git/trees/{sha}` per directory, without `recursive`. The file itself is then requested with `GET /repos/{owner}/{repo}/git/blobs/{sha}`. A commit, tree or blob already received in this supplement is not requested again.

**Limits:** 30 requests, the rate-limit request included; 1 MiB per response body; 512 KiB per file; 8 MiB of response bodies in total; 15 seconds per request; 90 seconds overall. A limit, a rate limit, a timeout, a transport failure or an unexpected HTTP status stops the supplement. Every file not yet decided is then `not_fetched`, and the outcome is `incomplete`. Rate limiting is recognized as `aftergreen-collect` recognizes it (`docs/collector.md`). It is never retried.

**Integrity:**

- A tree listing must name the SHA it was requested by, and must hash, as a Git tree object, to that SHA. A truncated listing cannot be checked, so a path through one is `tree_truncated`, even when the listing shows the entry.
- A blob's decoded bytes must have the tree entry's size, and must hash, as a Git blob, to the requested SHA. A blob whose `encoding` is not `base64` is the file status `unsupported_encoding`; content that does not decode as base64 fails the check.
- A reply that fails these checks stops the supplement (`object_mismatch`).

The link from commit to root tree is taken from the API's JSON and not recomputed. The supplement binds each fetched file to its revision through the hashes it recomputes:

- the commit's root tree;
- every tree on the path;
- the blob.

Nothing is written:

- after a stop for `repository_mismatch`, `repository_private`, `unexpected_redirect`, `revision_mismatch` or `object_mismatch`;
- after an interrupt (`cancelled`);
- after any stop before request 2 has passed;
- when the supplement would exceed 2 MiB (`artifact_too_large`).

After other stops, the artifact is written with the outcome `incomplete`.

## 3. File outcomes

Each requested file gets one status. When a manifest or lockfile path was not given, both sides get `not_requested`.

| `status` | Meaning | Also given |
| --- | --- | --- |
| `fetched` | a regular file (mode `100644` or `100755`) whose bytes were received and checked | `mode`, `blob_sha`, `bytes`, `sha256`, `text`, `line_count`, `bom` (only when true) |
| `missing` | the path has no such entry: a segment is absent, or a segment before the last is a file | `at` |
| `not_regular` | `reason` `symlink`, `submodule` or `directory`: the entry at segment `at` is a symbolic link, a submodule, or (for the last segment) a directory. `other` is any other mode | `reason`, `at` |
| `too_large` | the file is larger than 512 KiB, by the size its listing states (sizes are not part of a tree's hash). Its blob is not requested | `blob_sha`, `bytes` |
| `unsupported_encoding` | the blob response's `encoding` is not `base64` | `blob_sha` |
| `tree_truncated` | the listing of the directory before segment `at` was truncated | `at` |
| `revision_unavailable` | the side's head commit was not available (404, 409 or 422) | |
| `not_fetched` | the supplement stopped first | |
| `not_requested` | no path was given | |

`at` counts path segments from 1. `text` is `utf8` when the bytes are valid UTF-8 after a leading byte-order mark (U+FEFF) is dropped, and `not_utf8` otherwise.

**Lines** are numbered after a leading byte-order mark is dropped (`bom: true`), as `bundle-v1.md` section 4 numbers a log: split on LF, a CR directly before an LF is dropped, and a final LF starts no line. A line's `line_sha256` is the SHA-256 of its bytes as numbered. It is given only for a line kept whole and unchanged (section 5).

## 4. Differences

Each role is compared only when its file is `fetched`, with `text` `utf8`, on both sides. Otherwise its `status` is `not_compared`, with the `reason`:

- `not_requested`;
- `file_unavailable`;
- `not_utf8`;
- `too_many_lines`: a workflow over 2,000 lines;
- `invalid_json`, which includes nesting deeper than 64 objects and arrays;
- `not_an_object`;
- `unsupported_lockfile_version`: a lockfile whose `lockfileVersion` is not the number written exactly as `2` or `3`.

A compared comparison also gives `same_bytes`: whether the two files' bytes are equal. Files can differ where no listed difference shows: in line endings, in a byte-order mark, or in manifest and lockfile members that are not compared.

Differences run from the baseline (the earlier, successful run) to the failed run. `removed` means only in the baseline, `added` only in the failed run, and `changed` in both with different values.

### 4.1 Workflow lines

The two workflow files are compared line by line, as bytes. The edit script is the canonical longest-common-subsequence script:

1. `L[i][j]` is the length of the longest common subsequence of baseline lines `i…` and failed lines `j…`.
2. Starting at the first line of each, while lines remain on both sides, one step is taken:
   - when the two lines are equal, they match, and both advance;
   - otherwise, when `L[i+1][j] >= L[i][j+1]`, baseline line `i` is removed;
   - otherwise failed line `j` is added.
3. Lines left on one side are removed or added.

A **hunk** is a maximal run of removed and added lines. Its `baseline` and `failed` members are each `{start, count}`:

- `start` is the line number of the hunk's first line on that side;
- when `count` is 0, `start` is the number of the side's next line, or `line_count` + 1 at the end of the file.

`lines` lists the changed lines of the listed hunks, in hunk order, each hunk's baseline lines before its failed lines. Each is `{side, line, line_sha256, text, job, step, key}`:

- `text` is the kept text (section 5).
- `job`, `step` and `key` are the line's workflow context (section 4.2). They are given only when the side's structure is `recognized`, and each only when it applies.

### 4.2 Workflow structure

Each side's workflow is read by indentation, without a YAML parser. Its `structure` is `recognized`, or the code of the first rule it breaks. An unrecognized side gets no contexts and no steps; its line differences are still listed.

- **Neutral lines.** A line that is empty, only spaces and tabs, or whose first character other than a space or tab is `#` is neutral. A neutral line takes the context of the nearest earlier other line, and has none before it.
- **Indentation.** Every other line's indentation is its count of leading spaces. A tab before its first other character breaks `tab_indent`.
- **Documents.** A line `---` or `...`, optionally followed by spaces or tabs and a comment, at indentation 0 after any non-neutral line breaks `multiple_documents`. Before every other line it is neutral.
- **Key lines.** A key line's text after its indentation is a key followed by `:` and then the end of the line, a space or a tab. The key is a plain key matching `[A-Za-z0-9_.-]+`, or a quoted key `"…"` or `'…'` with no quote of the same kind inside; its name is the text between the quotes. Its value is empty when nothing but spaces or tabs and an optional `#` comment follows the `:`.
- **Reading order.** Each non-neutral line is read by the first of these that applies:
  - a line at indentation 0, by the top-level rule;
  - outside the jobs block, a deeper line belongs to the current top-level key;
  - inside it, a line at or below `J`, by the job rules;
  - a deeper line, by the steps rules while a steps block is open, and otherwise by the job-key rules.
- **Top level.** The first non-neutral line must be at indentation 0, and every non-neutral line at indentation 0 must be a key line (`unrecognized_top_level`). The key `jobs` with an empty value opens the jobs block; any other value breaks `jobs_not_block`. A file without `jobs` breaks `no_jobs`.
- **Jobs.**
  - The first non-neutral line inside the jobs block sets the job indentation `J`, which must be above 0.
  - A line at `J` must be a key line (`unrecognized_job`). Its key is a job ID.
  - A line between 0 and `J` breaks `unrecognized_indentation`.
- **Job keys.**
  - Inside a job, the first non-neutral line sets the key indentation `K`, which must exceed `J`.
  - A line at `K` must be a key line (`unrecognized_job_key`). Its key is a job key.
  - A line between `J` and `K` breaks `unrecognized_indentation`.
- **Steps.** The job key `steps` with an empty value opens a steps block; any other value breaks `steps_not_block`.
  - The block's first non-neutral line must be an item line, at an indentation `S` of at least `K`, whose text is `-` or starts with `- ` (`unrecognized_steps`). An empty block is read only when it ends at a line at or below `J`, or at the end of the file; a line at `K` right after `steps:` breaks this rule.
  - Each item line at `S` starts the next step, numbered from 1 within the job.
  - A line at `K` that is not an item line ends the block, and is read as a job key. A line between `J` and `K` ends it too, and breaks `unrecognized_indentation`.
  - A line deeper than `S` belongs to the current step.
  - Any other line, between `K` and `S` or at `S` without `-`, breaks `unrecognized_steps`.
- **Step keys.**
  - A step's key indentation `P` is the column of the first non-space character after the item's `-`. For an item line with nothing but spaces or tabs after its `-`, it is the indentation of the step's next non-neutral line.
  - A step line at `P` must be a key line, or be the item line itself (`unrecognized_step`). Its key is a step key.
  - A step line deeper than `S` but less deep than `P` breaks `unrecognized_step`.
  - A line deeper than `P` keeps the current step key.

A line's context:

- outside the jobs block: `key`, the top-level key;
- in a job: `job`, and `key`, the current job key (absent on the job ID line itself);
- in a step: `job`, `step`, and `key`, the current step key (absent on an item line with no key).

**Steps.** A step spans from its item line to its last non-neutral line. It is touched on a side when a changed line on that side has its context, neutral lines included. `steps` lists every touched step, failed side first, then by line. Each entry is `{side, job, step, start, end, change, keys, name, id, uses}`:

- `change` is `added` (failed side) or `removed` (baseline side) when every non-neutral line of the step changed; otherwise it is `changed`;
- `keys` are the sorted step keys of its changed lines, each kept from the earliest line that names it;
- `name`, `id` and `uses` are the inline values of those keys at `P`, kept as text (section 5). Each is given only when present and not empty.
  - The inline value is the text after the key's `:` and its spaces or tabs.
  - A value that starts with `"` or `'` is the text up to its last same quote, without the quotes, or to the end of the line when there is none.
  - A value that starts with `|` or `>` (a block scalar) gives none.
  - Otherwise the value ends before the first space or tab followed by `#`, and its trailing spaces and tabs are dropped.

Steps are not matched across the two sides.

### 4.3 Manifest dependencies

The manifest must be one JSON object (`invalid_json`, `not_an_object`). Its four sections, in this order, are `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies`. A section whose value is not an object counts in `notes` as `section_not_object`. An entry whose value is not a string counts as `value_not_string` and is treated as absent on that side, so it can appear as added or removed.

When a name repeats within an object, the last one counts, as in JavaScript's `JSON.parse`, and each repeat counts as `duplicate_key`. Repeats are counted in the objects read: the manifest itself and its four sections. `notes` gives these counts for each side, and only those that are not zero.

`changes` lists, by section and then by name in byte order, every entry that was added, removed or changed. Each is `{section, name, change, baseline, failed}`:

- `name` is kept as found on the failed side, or on the baseline when the failed side lacks it;
- a side's member is `{value, line, line_sha256}`, where `line` is the line of the entry's name. It is absent when the entry is absent on that side.

### 4.4 Lockfile packages

The lockfile must be one JSON object whose `lockfileVersion` is the number written exactly as `2` or `3` on both sides (`unsupported_lockfile_version`), with a `packages` object. Its entries are keyed by package path, for example `node_modules/a` or `""` for the root.

- **Compared fields:** `version`, `resolved` and `integrity`, which must be strings, and `link`, which must be a boolean. A field of another type counts as `field_invalid` and is treated as absent. A package that is not an object counts as `package_not_object` and is treated as absent.
- **Repeated names:** they count and resolve as in section 4.3, in the lockfile itself, its `packages` object and each package.

`changes` lists, by path in byte order, every package that was added, removed or changed. Each is `{path, change, fields, baseline, failed}`:

- `fields` lists the compared fields that differ, in the order above, a field present on one side only included;
- `path` is kept as `name` is in section 4.3;
- a side's member holds that side's compared fields and `{line, line_sha256}`, the line of the package's key.

### 4.5 Listing limits

The totals count everything; only the first entries are listed.

| List | Total | Listed | Limit |
| --- | --- | --- | --- |
| workflow hunks | `hunks_total` | `hunks` | 200 |
| workflow lines | `changed_lines` | `lines` | 400 |
| workflow steps | `steps_touched` | `steps` | 200 |
| manifest changes | `totals` | `changes` | 400 |
| lockfile changes | `totals` | `changes` | 500 |

## 5. Kept text

Each kept string is cleaned and redacted as one line of a log is (`docs/collector.md`, "From log to bundle", steps 2 and 3, rule set `aftergreen.redaction.1`):

- **Workflow lines:** each file is processed whole, so that private-key blocks across lines are withheld. A changed line keeps its redacted text.
- **Job IDs and key names** in contexts and steps: each is processed as one line, and is withheld when its line is withheld. The grammar of section 4.2 restricts them to keys.
- **Values:** a step's `name`, `id` and `uses`, and every manifest and lockfile string (a name, value, package path or field). Each is processed as one line.
  - It is withheld (`redacted`) when a line it is on is withheld or changed by redaction: a value's own line and, for a JSON value, its name's line too. A rule can match a secret by the name it is assigned to, which the value alone does not show.
  - It is withheld as `too_long` when a line it is on is too long to scan.
  - Harmless names can trigger this. A dependency named `js-tokens` or `jsonwebtoken` makes the assignment rule match its line, so that entry's name and value are withheld.

A line over 2,048 bytes after cleaning or after redaction is not kept (`too_long`). A withheld line is not kept (`redacted`). A string that is not kept is written as `{"withheld": "redacted"}` or `{"withheld": "too_long"}` in its place.

`line_sha256` is given only for a line kept whole and unchanged. The digest of a redacted, withheld or unscanned line would let a guessed secret be confirmed against it.

Redaction is rule-based and cannot guarantee that kept text is free of secrets. It reads one line at a time, so a secret split across lines can pass.

## 6. The supplement

A supplement is one JSON object, at most 2 MiB, encoded as a pair comparison is (`pair-comparison-v0.md` section 7). That encoding writes `<`, `>` and `&` in six bytes each, so kept text can make a supplement too large; it is then not written (`artifact_too_large`). Its members, in order:

| Member | Content |
| --- | --- |
| `schema` | `"aftergreen.source-context.v0"` |
| `basis` | `"run_head_sha"` |
| `statements` | the three fixed statements of section 8, in order |
| `outcome` | `complete`, or `incomplete` when the supplement stopped |
| `stop` | when `incomplete`: `{stage, code, http_status}`, with `http_status` only when a response gave one |
| `fetched_at` | when the requests began, UTC, to the second |
| `failed` | `{schema, evidence_sha256, run_id, run_attempt, job_id, head_sha, tree_sha}`: the validated bundle's values and the root tree read for its head commit (`tree_sha` absent when unavailable) |
| `baseline` | the same for the success artifact |
| `repository` | `{id, full_name}`: the bundle's repository, as checked by request 2 |
| `files` | the six file entries of section 3: workflow, manifest and lockfile, each failed then baseline. Each is `{role, side, path, status, …}`, with `path` absent when not requested |
| `workflow` | `{status, reason, same_bytes, structure, changed_lines, hunks_total, hunks, lines, steps_touched, steps}`. `structure` is `{failed, baseline}`, and `changed_lines` is `{failed, baseline}` |
| `manifest` | `{status, reason, same_bytes, notes, totals, changes}`. `notes` is `{failed, baseline}`, and `totals` is `{added, removed, changed}` |
| `lockfile` | `{status, reason, same_bytes, lockfile_version, notes, totals, changes}`, where `lockfile_version` is `{failed, baseline}` |
| `requests` | every request made, in order: `{stage, route, status}`, with `status` absent when no response came |

`reason` is given only when `not_compared`. The other members of a comparison are given only when `compared`.

## 7. The summary and the check

The command prints a summary, `aftergreen.source-context-summary.v0`, which keeps no source text. It holds no path, name, job, step, key or value. It has:

- the outcome and its stop;
- the statements;
- the SHA-256 and size of the artifact that was written;
- both sides' evidence digests, head SHAs and root trees;
- each file's role, side, status, reason, `at`, mode, size, line count, text encoding and digests;
- each comparison's status, reason, `same_bytes`, structure codes, counts, notes and totals;
- the number of requests, and the core allowance that `GET /rate_limit` reported.

When nothing is written, the summary holds no statements:

- for refused inputs: the outcome `refused`, the refusal's code, its `validator_code` and `fields` when given, and `requests` 0;
- for a stop: the outcome `stopped`, the code, the stop, the number of requests, and the allowance when it was read.

`-check ARTIFACT FAILED BASELINE` checks a supplement offline against the two inputs, without its sources. It reports the first problem that applies:

| Code | Problem |
| --- | --- |
| `artifact_too_large` | the supplement is over 2 MiB |
| `artifact_invalid` | not one JSON document of the members of section 6; a statement differs; a file entry gives other members than its status does in section 3; a comparison, or its `same_bytes`, does not follow from its two files as section 4 derives it; a side's file statuses do not fit its root tree and the outcome; or a list is null or a note is not positive |
| the refusal codes | the inputs are refused, as in section 1 |
| `input_mismatch` | `failed`, `baseline` or `repository` differs from the validated inputs in a schema, digest or ID, or a workflow path differs from the run's |
| `revision_mismatch` | a `head_sha` differs from its run's |
| `citation_out_of_range` | a hunk, line or step cites a line outside its file's `line_count`, or a listed count exceeds its total |
| `not_canonical` | other bytes than the canonical encoding |

Cited text and digests can be checked only against the files themselves, for example with `git show <head_sha>:<path>`. Each `line_sha256` names the bytes a citation refers to. The Go function `VerifySources` does that check for the tests: it rebuilds a supplement from the inputs and the same fetched bytes, and compares the result byte for byte.

## 8. Statements

Every supplement, and the summary of a written supplement, holds these statements, in order:

1. "These files were read at each run's head commit (head_sha, run metadata). A run's head SHA does not prove what its job checked out; nothing here is job-checkout evidence."
2. "A difference is a fact to investigate. Nothing here says that a difference caused the failure or that the two runs are comparable."
3. "Kept text was cleaned and redacted with aftergreen.redaction.1. Redaction is rule-based and cannot guarantee that the text is free of secrets."

## 9. What a supplement does not establish

- what either job checked out, installed or ran;
- that the workflow file read is the definition the run used, or anything about the reusable workflows and actions it calls;
- that the lockfile matches the packages installed;
- the cause of the failure, or that the two runs are comparable;
- that kept text is free of secrets;
- that the commit's root tree is the one the API reported. The trees and blobs below it are checked against their IDs;
- that a size above the file limit is exact. It is the size the listing states, which a tree's hash does not cover;
- that no kept fact confirms a withheld value. Line digests are given only for clean lines, but each file's `sha256`, `blob_sha` and size describe the whole file, which anyone can read while the commit is public.
