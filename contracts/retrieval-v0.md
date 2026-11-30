# Investigation retrieval contract v0

Version string `aftergreen.retrieval.v0`. This contract is normative. It is implemented by the Go package `collector/retrieve` and the command `aftergreen-retrieve`. The synthetic evaluation in `eval/retrieval/` measures it; nothing in that directory is read by the command.

A retrieval view ranks evidence for one investigation question. It is computed offline, with no network, no model and no hosted service, from four inputs:

- one failed bundle v1;
- the success artifact v0 captured as its baseline;
- a source context supplement (`source-context-v0.md`) that checks against those two;
- a question written by the user.

The ranking is a lexical baseline. Every evidence card names where its text comes from and what it does not cover.

- **Relevance, not cause.** A card's score says how well the passage's words match the question's words under BM25 (section 4). It is not a probability, a diagnosis or a cause, and a high score does not mean the passage explains the failure.
- **Only kept text.** Passages are built from the bundle's and the success artifact's included log lines and from the supplement's kept, changed source lines and entries. Nothing is written for an omitted or withheld line. A passage never crosses one.
- **Run-head source.** Source passages are the supplement's text of files it records as read at each run's head commit. They are not evidence of what a job checked out.
- **Private output.** The view holds copied log and source text, so it is written only under a directory named `imports`, with mode 0600, as a source context supplement is. The command's summary holds no copied text.

## 1. Inputs and refusals

- The failed bundle and the success artifact are validated and bound as `source-context-v0.md` section 1 describes, with its refusals and codes.
- The supplement must pass that contract's check (section 7 there) against them. Otherwise the view is refused with code `supplement_rejected`, plus the check's code in `supplement_code`.
- The question:
  - must be valid UTF-8 of at most 512 bytes with no control character;
  - must give at least one token and at most 64 distinct tokens (section 3) (`question_invalid`).
- `k`, the most cards listed, is 1 to 50, and 10 when not given (`k_invalid`).
- A view that would exceed 4 MiB (section 6) is refused with code `view_too_large`.

## 2. Passages

A passage is a run of at most 8 adjacent original lines of one source, or one changed entry.

| Input | Side | Source | Passages |
| --- | --- | --- | --- |
| `failed_bundle` | `failed` | the bundle's job log, by its `id` | its included lines |
| `success_artifact` | `baseline` | the artifact's job log, by its `id` | its included lines |
| `source_context` | `failed`, `baseline` | `workflow` | the supplement's listed changed lines of that side whose text is kept |
| `source_context` | `failed`, `baseline` | `manifest`, `lockfile` | one per change and side present in the supplement's `changes` |

**Lines** (job logs and the workflow):

- A segment is a maximal run of usable lines whose numbers are consecutive. A log's usable lines are its included lines. The workflow's are the listed changed lines of one side whose text is kept.
- An omitted, withheld, unlisted or missing line ends a segment.
- Each segment is cut into passages of 8 lines from its first line, so its last passage can be shorter.
- A missing log, a workflow that is not compared, and a comparison that is not compared give no passage.

**Entries** (manifest and lockfile changes):

- A manifest entry's fields are its `section`, `name`, `change` and that side's `value`.
- A lockfile entry's fields are its `path`, `change`, `fields`, and that side's `version`, `resolved`, `integrity` and `link`.
- A withheld string is shown on the card as withheld and is not indexed. The entry's line is the line its change cites for that side.
- Only the supplement's listed changes are used.

A passage's indexed text is its lines' text, or its entry's kept strings: the `section`, `name` and `value` of a manifest entry, or the `path`, `version`, `resolved` and `integrity` of a lockfile entry. The `change` and `fields` are shown on the card but not indexed: they are not source text. A passage whose text gives no token (section 3) is not indexed.

**Order.** Passages are numbered in this order:

1. the failed log, then the baseline log;
2. the failed workflow, then the baseline workflow;
3. the manifest changes, then the lockfile changes, each in the supplement's order, failed side before baseline within a change.

Within each source, passages run by line.

## 3. Tokens (`aftergreen.tokens.1`)

Text is tokenized in this order:

1. **Timestamp:** a log line loses one leading timestamp matching `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z `.
2. **Redaction markers:** each marker is replaced by a space. A marker is the form the redaction rules write: `[REDACTED:`, a rule name of lower-case ASCII letters and digits in parts joined by single hyphens, and `]`. A job can print text of this form itself; it cannot be told apart, and is treated the same way. Other bracketed text is ordinary text.
3. **Lower case:** each character is lowered by its Unicode simple lowercase mapping.
4. **Tokens:** a token is a maximal run of characters that are letters (Unicode category L) or decimal digits (Nd). A token is kept when it has 2 to 64 characters.

The question's tokens are its distinct tokens, in byte order.

## 4. Ranking (BM25)

- `N` is the number of indexed passages, and `df(t)` is the number of passages that contain token `t`.
- `tf(t, p)` is the number of times `t` occurs in passage `p`, and `|p|` is `p`'s token count. `avgdl` is the mean of `|p|` over the indexed passages.
- `IDF(t) = ln(1 + (N − df(t) + 0.5) / (df(t) + 0.5))`.
- `score(p) = Σ IDF(t) · tf(t,p) · (k1 + 1) / (tf(t,p) + k1 · (1 − b + b · |p| / avgdl))`. The sum runs over the question's distinct tokens that occur in `p`, in byte order, with `k1 = 1.2` and `b = 0.75`.
- A score is rounded to 6 decimal places, halves away from zero. The rounded value is the one ranked and written.
- Arithmetic is IEEE 754 double precision, in the order written. The product `k1 · (…)` is rounded before it is added, so that it is never fused into a multiply-add. The natural logarithm is the platform's (Go's `math.Log`), whose last bit can differ between processor architectures. So a score that lies at a rounding boundary can, rarely, differ by 0.000001 between architectures, and a view built on one can then fail the check (section 7) on another.

**Ranking:**

- Passages with a score above 0 are ranked by score, highest first.
- Ties are broken by input (`failed_bundle`, `success_artifact`, `source_context`), then side (`failed`, `baseline`), then source kind (job log, `workflow`, `manifest`, `lockfile`), then first line, then passage number.
- The first `k` are listed as cards. Fewer are listed when fewer match.

## 5. Cards

Each card is `{rank, score, input, side, source, path, span, lines, entry, matched_terms, coverage}`:

- `path` is given for source passages only: the supplement's file path.
- `span` is `{start, end}`, the first and last original line.
- `lines` is `[{n, text, …}]` for line passages. Log lines give the text as stored in the input, timestamp included. Workflow lines give the supplement's kept text, with the line's `job`, `step` and `key` when the supplement gives them.
- `entry` is the entry's fields, for entry passages.
- `matched_terms` are the question's tokens that the passage contains, in byte order.

`coverage` states what the card does not show.

**Log passages:**

- `extent`: the log's extent.
- `before` and `after`: what is next to the passage. Each is `{state}`, where `state` is one of:
  - `start_of_log` or `end_of_log`;
  - `not_received`: after the last line of a log whose extent is not `complete`;
  - `continues`: the next line is in the next passage of the same segment;
  - `omitted`, with the omitted range's `reason` and its number of `lines`.
- `redacted_inline`: whether a line holds a redaction marker (section 3).
- `last_line_may_be_cut`: whether the passage holds the last line of a log whose extent is not `complete`.

**Workflow passages:**

- `basis`: `run_head_sha`.
- `before` and `after`:
  - `start_of_file` or `end_of_file`: the passage holds the file's first or last line;
  - `withheld`: the neighbouring line is listed with its text withheld;
  - `continues`: as for logs;
  - `not_listed`: any other line, unchanged or beyond the listing limit.
- `redacted_inline`: as for logs.
- `lines_complete`: whether the supplement lists every changed line of the workflow.

**Entry passages:**

- `basis`: `run_head_sha`.
- `entry_fields_only`: `true`. The line's full text is not kept, so only the entry's fields are shown.

## 6. The view

A view is one JSON object, at most 4 MiB, encoded as a pair comparison is. Its members:

| Member | Content |
| --- | --- |
| `schema` | `"aftergreen.retrieval.v0"` |
| `statements` | the four statements of section 8 |
| `question` | `{text, tokens}` |
| `k` | as given |
| `inputs` | each input's binding: the failed bundle's and success artifact's `schema`, `evidence_class`, `evidence_sha256` and `head_sha`, and the supplement's `schema`, `sha256` (of its bytes), `outcome` and `requests`, the number of requests it records (0 for a supplement made without reading anything) |
| `index` | `{tokenizer, passage_lines, k1, b, passages, sources}`. `sources` gives eight rows: each job log, and each side of the workflow, manifest and lockfile. A row gives its input, side and source, its state, and its passage and line (or entry) counts. A job log's state is its `status` and, when present, its `extent`. A source file's state is its comparison's `status` and `reason`, and that side's `file_status`. A row with no passages therefore shows when its log is missing or its file was not compared. A compared file can still give none: its changed lines can all be withheld, or give no word, or it can have none on that side |
| `ranking` | `{matched, listed}` |
| `cards` | the listed cards, by rank |

**The summary** (`aftergreen.retrieval-summary.v0`) is what the command prints. It holds:

- the outcome: `written`, or `refused` with its code;
- the statements;
- the view's SHA-256 and size;
- the number of question tokens;
- the index's source rows, with their states and counts, and the ranking counts;
- per card: rank, score, input, side, source (the job log's source ID, or `workflow`, `manifest` or `lockfile`), and span.

It holds no question text, token, path, line text, field or term.

## 7. The check

`-check VIEW FAILED BASELINE SUPPLEMENT` recomputes the view from the three inputs and the view's own question and `k`, and compares the bytes. It reports one of these:

- `view_too_large`: the view, or the view rebuilt from the inputs, is over 4 MiB;
- `view_invalid`: not a view, or a view whose own question or `k` is not valid;
- the refusals of section 1;
- `view_mismatch`, with the JSON Pointer of the first member that differs. The pointer names only members defined here and array indexes.

A card whose text, line numbers, span, score or coverage was changed therefore fails the check.

## 8. Statements

Every view and the summary of a written view hold these statements, in order:

1. "Scores rank passages by BM25 retrieval relevance to the question's words. They are not probabilities, diagnoses or causes."
2. "Log passages hold only included lines. Omitted and withheld lines are never shown or filled in, and no passage crosses one."
3. "Source passages are the supplement's text of files it records as read at each run's head commit. A run's head SHA does not prove what its job checked out."
4. "The baseline is a provisional success artifact. Nothing here shows that the two runs are comparable."

## 9. What a view does not establish

- that a listed passage explains the failure, or that an unlisted one does not;
- anything about omitted, withheld or unlisted lines;
- what a job checked out, installed or ran;
- that the words of a question name the right evidence: a lexical ranking finds only passages that share the question's words;
- that the inputs are what they say. The check shows only that a view follows from the inputs it is given: a supplement made without any request, as the synthetic ones are, checks just as well. `evidence_class` gives the bundle's and the artifact's own class, and the supplement's `requests` how many requests it records;
- that the two runs are comparable. The baseline is provisional, and cards from the two sides are listed together only because they share words with the question.
