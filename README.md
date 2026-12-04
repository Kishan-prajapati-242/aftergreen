# Aftergreen

Aftergreen is planned as an evidence workbench for failed GitHub Actions runs. Its question: what changed since the last comparable passing run, and which of those changes could explain the failure? A changed line is something to investigate, not proof of a cause.

## Try it

The web prototype is live at <https://kishan-prajapati-242.github.io/aftergreen/>, a static page on GitHub Pages. Everything it ships is synthetic.

1. **The demo:** "Open the synthetic demo" shows views that the Go retriever made for three invented failures, with each card's original line numbers, the gaps next to it and a coverage map.
2. **A new question:** on the overview, choose "Ask a new question", then the example "Case A". Type `Which npm error stopped the install?` and press Enter. The retriever, compiled to WebAssembly, ranks the example's passages in the tab: 8 cards, the first of them the failed job's log lines 41–48, with `npm error code EBADENGINE`.
3. **Only common words:** replace the question with `what was the project goal?` and press Enter. The page says that no passage of these files shares more than common words with it, and marks the 3 cards it still lists.
4. **Files you choose:** the three slots take a failed bundle v1, its baseline success artifact and a source context supplement. Choose the synthetic [case-a-failed.json](eval/retrieval/inputs/case-a-failed.json), [case-a-baseline.json](eval/retrieval/inputs/case-a-baseline.json) and [case-a-supplement.json](eval/retrieval/inputs/case-a-supplement.json), downloaded from this repository, then type step 2's question again and press Enter: the same 8 cards.

Case A is one of the evaluation's invented cases, so these steps show how the page behaves, not how accurate it is. It ranks passages by the words they share with the question (BM25) and cites their lines. It does not write an answer, diagnose a cause or show that the two runs are comparable, and no model or agent takes part. The page's code sends nothing you choose or type; GitHub, which serves the page, sees which of its files are fetched and logs visitors' IP addresses ([details](web/README.md)).

## Status

Early. What exists today:

- **Evidence bundle contracts.**
  - [v0](contracts/bundle-v0.md) holds simulated data only.
  - [v1](contracts/bundle-v1.md) holds one failed job collected from a public repository.
  - Each has a Go validator and a dependency-free TypeScript validator. The two agree on every shared case.
- **A deterministic comparison** ([contract](contracts/comparison-v0.md)) of a failed run and an explicitly supplied baseline in a v0 bundle. It refuses v1 by name until v1 compatibility is designed.
- **A bounded, read-only collector** for one failed job of a public GitHub Actions push run ([details](docs/collector.md)). It writes a sanitized v1 bundle. For each failure line it includes, it also tries to keep every line back to the nearest step header, so that the inspector can cite that header. It does so only when all of those lines can be included within the limits, with none withheld or over-long.
- **An offline inspector** for one v1 bundle ([contract](contracts/inspection-v0.md)). It lists mechanical observations, each citing original line numbers: recognized error markers, non-zero exit lines and step headers. It also lists what the bundle cannot show: missing sources, an incomplete log, omitted lines, an undetermined step, unresolved checkout and matrix. It copies no log text and states no cause.
- **A selection audit** in the collector (`aftergreen-audit`). For one collected log, it counts how many lines matching the inspector's known patterns the selection includes or omits, and why. Those patterns are also selection signals, so the counts mostly show what the line budget, long lines and redaction cost. That is coverage of these patterns only, not diagnosis accuracy.
- **A baseline candidate preview** (`aftergreen-candidates`, [details](docs/collector.md#baseline-candidates)). For one failed job of a public push run, it searches once for earlier successful push runs of the same workflow and branch. It lists up to five, each with its run ID, attempt, times and mechanical checks, each of which passes, fails, stays unknown or is not checked. It reads metadata only, without a credential, and never chooses a baseline. A run that passes every check is a candidate for a person to review, not a run shown to be comparable: the same job name does not establish the same job, and matrix values stay unresolved.
- **A pinned baseline capture** (`aftergreen-baseline`, [details](docs/collector.md#baseline-capture)) and the success artifact contract v0 that it writes ([contract](contracts/success-v0.md)).
  - For a failed job and a successful job that a person pinned, it re-reads both runs and their complete job lists, and checks the pair: repository, workflow, push events, branch, job name, outcomes and times.
  - Only if every check passes does it download the successful job's log and write a redacted, validated artifact.
  - The artifact is provisional: whether the whole successful run finished before the failed run started is unresolved, because the API reports no run completion time. Checkout and matrix stay unresolved too.
  - Bundle v1 still holds failed jobs only. The success artifact has a Go validator, but no TypeScript one yet.
- **An offline pair comparison** (`aftergreen-pair`, [contract](contracts/pair-comparison-v0.md)) of one failed v1 bundle with one success artifact captured for it.
  - It validates both. It refuses a pair whose `failed_reference` does not name the failed bundle's run, and inputs given in the wrong order.
  - It lists differences side by side: run and job metadata, and the pattern observations of each side's included log lines, with their line numbers and up to 3 equal lines among the other side's included lines.
  - It also counts each side's omitted lines by reason, and lists what neither document establishes: the whole run's completion, checkout, matrix, commit ancestry and missing source files.
  - A result is always indeterminate. It never says the runs are comparable or what caused the failure, and it copies no log text.
- **A source context supplement** (`aftergreen-source`, [contract](contracts/source-context-v0.md), [details](docs/collector.md#source-context)) for one failed v1 bundle and the success artifact captured for it.
  - It validates and pairs the two as `aftergreen-pair` does. Then, with unauthenticated read-only requests to the GitHub API, it reads each run's workflow file at the run's head commit. When you name them, it also reads one `package.json` and one `package-lock.json`, at the same path on both sides.
  - It checks every file it reads against the Git object IDs of that commit's directories. A missing file, a symbolic link, a submodule, an oversized file or a rate limit is recorded as such; no other path is tried.
  - It lists the differences from the baseline to the failed run, citing original line numbers on both sides:
    - changed workflow lines, with their job, step and key;
    - steps added, removed or changed;
    - changed npm dependencies and lockfile packages.
  - These files are **run-head source context, not checkout evidence**: a run's head SHA does not prove what its job checked out. The supplement never calls a difference the cause of the failure.
  - It keeps the changed lines and values as text, cleaned and redacted, so the command writes it with mode 0600 and only under a directory named `imports`. This repository ignores `imports/`, but the command does not consult git. Redaction cannot guarantee that the text is free of secrets.
- **An offline investigation retrieval** (`aftergreen-retrieve`, contracts [v0](contracts/retrieval-v0.md) and [v1](contracts/retrieval-v1.md), [details](docs/collector.md#retrieval)). It takes one failed v1 bundle, the success artifact captured for it, a source context supplement that checks against both, and a question.
  - It indexes only the included log lines of both sides and the supplement's kept, changed lines and entries. A passage holds at most 8 adjacent original lines, or one entry, and never crosses an omitted or withheld line.
  - It ranks passages with a deterministic BM25 baseline, with fixed rules for words, passages, ties and the number of cards. A score measures how well a passage's words match the question's. It is not a probability, a diagnosis or a cause.
  - Each card names its input, side, source and original line span. It also states what the card cannot show: omitted, withheld or unreceived lines next to it, lines that hold a redaction marker, and, for source files, that they are run-head context. The view also gives each source's state, such as a missing log or a file that was not compared, the inputs' evidence class, and the number of requests the supplement records.
  - With `-schema aftergreen.retrieval.v1`, the view also names the question's function words, such as "the" and "what", and counts the matched passages that share any other word with it. So it can say when no passage of its inputs shares more than common words with the question. The ranking is v0's, and no card is removed. The default stays v0.
  - The view copies log and source text, so it is written with mode 0600 and only under a directory named `imports`. Stdout gets counts, digests, sources and line spans, with no text. `-check` rebuilds a view from its inputs and reports the first difference. Nothing is requested and no model is called.
- **A synthetic retrieval evaluation** ([eval/retrieval](eval/retrieval/README.md)): three invented cases, twelve questions and seven negative cases. The relevant spans were labeled by the coding agent that wrote the ranker, not by a person. It reports Recall@k and MRR@10, checks forged views, and has a second implementation of the ranking. It measures how labeled spans rank in invented logs, not diagnosis. A second label set, `matches.json`, holds 47 questions with and without useful evidence in the same cases, to check what v0 and v1 views say; its counts restate the questions the agent chose and are not a measured benefit.
- **A web prototype** ([web](web/README.md)), live at <https://kishan-prajapati-242.github.io/aftergreen/> ([try it](#try-it)): a Svelte 5 and Vite workspace, served as a static page by GitHub Pages and runnable on your computer. A manual workflow builds it from `main` and deploys it once the owner, as the environment's required reviewer, approves ([details](web/README.md#github-pages)). It opens with a synthetic demo, can open a retrieval view you saved, and can rank a new question.
  - It shows the ranked cards with their original line numbers, the gaps next to them, a coverage map, filters by source and side, and each source's state.
  - The demo views are the Go retriever's output for synthetic inputs, checked by `go test`.
  - **A new question** is ranked in the browser tab by the Go retriever itself, compiled to WebAssembly (`collector/cmd/aftergreen-wasm`). It takes a failed bundle v1, its baseline success artifact and a source context supplement, or the synthetic example. It checks each file, that the baseline names this failed job and that the supplement checks against both, then ranks their passages for the question with BM25. It asks for contract v1: when no passage of the files shares more than common words with the question, the page says so before the cards, which stay listed and are marked. Its views were byte for byte those of `aftergreen-retrieve -schema aftergreen.retrieval.v1` on every synthetic case compared; a score at a rounding boundary can differ by 0.000001 between processors ([details](web/README.md#ask-a-new-question)).
  - A view you open is marked unverified: the browser checks its shape, not that it follows from its inputs.
  - The page's code does not upload or store files you open or rank, or your questions, or put them in the address, and it renders their text only as text. It loads only its own files, including the WebAssembly file; whoever serves the page sees which of them are fetched, and when. The browser, its extensions and the operating system are outside the page's control ([details](web/README.md)).
  - It ranks and cites passages. It does not answer questions or diagnose.
- **Twelve simulated development cases** ([eval/dev](eval/dev/README.md)) with expected comparison results.

Not built yet: choosing a baseline run, a two-run bundle, workflow and dependency files inside a bundle, establishing what a job checked out, retrieval beyond word matching (embeddings or vectors), model analysis, a web application beyond this static prototype, and any hosted service such as an API or a model.

## Requirements

- Go 1.27.3. The modules name it, and `GOTOOLCHAIN=local` stops Go from downloading another toolchain.
- Node 22.18 or later, for the TypeScript validator. It uses Node's built-in type stripping, on by default from 22.18, and has no npm dependencies.
- Optional: the GitHub CLI, logged in to github.com, for `-auth gh`.

## Usage

Run the commands below from the repository root. Each `sh` block can be pasted as it is.

Collecting a run reaches GitHub, so it is shown as syntax. `RUN_URL` is `https://github.com/OWNER/REPO/actions/runs/RUN_ID`, optionally followed by `/attempts/N`. `FILE` must be a path that does not exist yet, in a directory that does. Use an absolute path, because the command runs inside `collector/`, and keep the file outside version control: outside the repository, or under the git-ignored `imports/` directory:

```text
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-collect [-auth none|gh] [-job JOB_ID] -out FILE RUN_URL)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-probe [-auth none|gh] [-job JOB_ID] RUN_URL)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-audit [-auth none|gh] [-job JOB_ID] [-saved BUNDLE] RUN_URL)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-candidates [-job JOB_ID] RUN_URL)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-baseline [-auth none|gh] -failed-job JOB_ID -job JOB_ID -out FILE FAILED_RUN_URL BASELINE_RUN_URL)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-source [-manifest PATH] [-lockfile PATH] -out FILE FAILED_BUNDLE BASELINE)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-source -check FILE FAILED_BUNDLE BASELINE)
```

- **`-auth`:** without `-auth gh`, everything is unauthenticated. With it, the GitHub CLI's login is sent only on the job-log request. In the one repository tried, the job-log endpoint answered 403 without a credential.
- **`-job JOB_ID`:** for the probe, collect, audit and candidates commands, the failed job; needed when several jobs failed. `aftergreen-baseline` always takes both: `-failed-job` for the failed job and `-job` for the successful one.
- **Report only:** `aftergreen-probe` prints metadata and writes no bundle.
- **Audit only:** `aftergreen-audit` collects in memory, writes nothing, and prints pattern counts and capped line-number lists. With `-saved`, it also audits a saved bundle's selection, but only when the collected bytes are the bytes that bundle was built from. The saved bundle must be of the same job: `RUN_URL` must end in its `/attempts/N` and `-job` must give its job, checked before any request. Under `go run`, an exit status other than 0 is reported as 1, with Go printing `exit status N`. To see the command's own exit status, build it into the git-ignored `bin/` directory with `(cd collector && GOTOOLCHAIN=local go build -o ../bin/aftergreen-audit ./cmd/aftergreen-audit)`, then run `bin/aftergreen-audit` from the repository root.
- **Candidates only:** `aftergreen-candidates` is always unauthenticated and writes nothing. It prints a preview of earlier successful push runs that could serve as a baseline; it does not choose one.
- **Baseline capture:** both run URLs must end in `/attempts/N`, and `-failed-job` and `-job` pin the two jobs; nothing is chosen. `FILE` must not exist; the artifact is written with mode 0600 and never overwrites a file. It holds selected, redacted log lines and names, so keep it in the git-ignored `imports/` directory:
  1. Build the command into the git-ignored `bin/`: `(cd collector && GOTOOLCHAIN=local go build -o ../bin/aftergreen-baseline ./cmd/aftergreen-baseline)`.
  2. From the repository root, create the directory if needed (`mkdir -p imports/live`) and check that the path is ignored: `git check-ignore -v imports/live/NAME.json` must print the `.gitignore` rule for `imports/`.
  3. Run `bin/aftergreen-baseline [-auth gh] -failed-job JOB_ID -job JOB_ID -out imports/live/NAME.json FAILED_RUN_URL BASELINE_RUN_URL` from the repository root. Stdout is the capture report: IDs and the owner and repository name, but no log text. To keep it, redirect it into `imports/live/` as well.

  Exit status: 0 when the artifact was written; 1 when no artifact was written at `FILE`; 2 for invalid arguments or an unusable directory, before any request; 3 when the artifact was written but the report could not be printed.
- **Source context:** `aftergreen-source` takes a failed bundle and the success artifact captured for it, and never sends a credential.
  - `-manifest` and `-lockfile` name one `package.json` and one `package-lock.json`, relative to the repository root, read at the same path on both sides. Without them, only the workflow files are read.
  - `FILE` must lie under a directory named `imports` once symbolic links are resolved, as in the baseline capture steps above; check with `git check-ignore -v` that it is ignored. It is written with mode 0600 and never overwrites a file.
  - Nothing is requested while `GODEBUG` turns on Go's HTTP/2 debug logging. An interrupt writes nothing.
  - Stdout is a summary with statuses, counts, digests and commit SHAs, and no source text.
  - `-check` checks a saved supplement against its two inputs, offline.

  Exit status: 0 when the supplement was written, or checks; 1 when the inputs are refused, nothing was written, or the check finds a problem; 2 for invalid arguments or an unusable `FILE`, before any request; 3 when the supplement was written but the summary could not be printed.

Check a bundle with both validators. This example checks the producer fixture stored in the repository; for your own bundle, give its absolute path instead. `aftergreen-validate` checks bundles v0 and v1 only. A success artifact is validated by `aftergreen-pair` before it compares it:

```sh
(cd contracts/go && GOTOOLCHAIN=local go run ./cmd/aftergreen-validate -schema v1 ../cases-v1/valid-producer-fixture.json)
node contracts/ts/validate.ts -schema v1 contracts/cases-v1/valid-producer-fixture.json
```

Inspect a v1 bundle. This example inspects a synthetic case stored in the repository, then checks the stored expected result against the same bundle:

```sh
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-inspect ../contracts/cases-inspection-v0/bundles/failure-at-end.json)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-inspect -verify ../contracts/cases-inspection-v0/expected/failure-at-end.json ../contracts/cases-inspection-v0/bundles/failure-at-end.json)
```

Compare a simulated v0 bundle:

```sh
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-compare ../eval/dev/bundles/dev-01.json)
```

Compare a failed v1 bundle with a success artifact captured for it. This example compares a synthetic pair stored in the repository, then checks the stored expected result against the same pair:

```sh
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-pair ../contracts/cases-pair-comparison-v0/inputs/npm-failure-failed.json ../contracts/cases-pair-comparison-v0/inputs/npm-failure-baseline.json)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-pair -verify ../contracts/cases-pair-comparison-v0/expected/npm-failure.json ../contracts/cases-pair-comparison-v0/inputs/npm-failure-failed.json ../contracts/cases-pair-comparison-v0/inputs/npm-failure-baseline.json)
```

For your own files, give absolute paths. The result holds no log text. From either input it holds only source IDs and values restricted to fixed forms: IDs, commit SHAs, digests, timestamps, enumerated values, and integers such as line numbers, counts and exit codes. It still describes the inputs, so keep it with them, outside version control. Exit status: 0 for a result, or a result that verifies; 1 when the inputs are not compared or the result does not verify; 2 for invalid arguments or an unreadable file. Under `go run`, 2 is reported as 1.

Rank evidence for a question, offline. This example uses a synthetic case of the retrieval evaluation, writes the view under the git-ignored `imports/`, and then checks the view:

```sh
mkdir -p imports/retrieval
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieve -q "Why did npm ci fail?" -out ../imports/retrieval/case-a.json ../eval/retrieval/inputs/case-a-failed.json ../eval/retrieval/inputs/case-a-baseline.json ../eval/retrieval/inputs/case-a-supplement.json)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieve -check ../imports/retrieval/case-a.json ../eval/retrieval/inputs/case-a-failed.json ../eval/retrieval/inputs/case-a-baseline.json ../eval/retrieval/inputs/case-a-supplement.json)
```

- `-q` is the question: at most 512 bytes of UTF-8 with no control character, giving 1 to 64 distinct words. `-k` sets the number of cards, from 1 to 50; the default is 10. The question is a command-line argument, so it can appear in shell history and the process list; do not put a secret in it.
- `-out` must lie under a directory named `imports` once symbolic links are resolved, and must not exist. Delete the view before running the example again. The view is written with mode 0600. It holds copied log and source text, so keep it there.
- Stdout is a summary: the outcome, the statements, the view's SHA-256 and size, counts, and each card's rank, score, input, side, source and line span. It holds no question text, word, path or line text.
- `-check` rebuilds the view from the same inputs, question and `k`. It prints the first difference as a pointer such as `/cards/0/lines`.
- Once the inputs are read, an interrupt (SIGINT or SIGTERM) before the write writes nothing, and one during the write lets the write finish and remove its temporary file. A killed process can still leave that file, whose name starts with a dot and the name of `-out`. An earlier interrupt ends the command by the signal; one while the output directory is checked can leave two empty probe files with names of the same kind.
- Exit status: 0 when the view was written, or checks and the check result is printed; 1 when the inputs give no view, the command was interrupted after the inputs were read and before the write, the check finds a problem, or the check result cannot be printed; 2 for invalid arguments, an unreadable input or an unusable `-out`; 3 when the view was written but the summary could not be printed. Under `go run`, any status other than 0 is reported as 1.

Run the web prototype locally, from the repository root. `npm ci` downloads the pinned packages once, and `npm run dev` first compiles the retriever to WebAssembly with the local Go toolchain:

```sh
cd web
npm ci --ignore-scripts
npm run dev
```

Then open <http://127.0.0.1:5173/>. See [web/README.md](web/README.md) for the production build and its checks.

## Tests

```sh
(cd collector && GOTOOLCHAIN=local go test ./...)
(cd contracts/go && GOTOOLCHAIN=local go test ./...)
node --test contracts/ts/bundle.test.ts contracts/ts/bundle-v1.test.ts contracts/ts/validate.test.ts
python3 -I contracts/cases-source-context-v0/check.py
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieval-eval ../eval/retrieval)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieval-eval -rankings ../eval/retrieval) > "${TMPDIR:-/tmp}/aftergreen-rankings.json"
python3 -I eval/retrieval/check_ranking.py eval/retrieval "${TMPDIR:-/tmp}/aftergreen-rankings.json"
python3 -I eval/retrieval/check_ranking.py --matches eval/retrieval eval/retrieval/matches-report.json
(cd web && npm test && npm run check)
(cd web && npm run test:browser)
```

The tests are offline. `npm run test:browser` also needs a local Chrome, which it starts with a throwaway profile in which no host name but 127.0.0.1 resolves; Chrome still tries to reach its own services ([details](web/README.md#checks)). Collector tests use local mock servers and synthetic fixtures. `check.py` recomputes the source context cases from their synthetic files: a second implementation of that contract, by the same author. It does not reimplement redaction, and the stored expected files are the Go code's output. `aftergreen-retrieval-eval` prints the [retrieval evaluation](eval/retrieval/README.md)'s report, which `go test` also checks against the stored `report.json`. `check_ranking.py` recomputes every ranking of that evaluation from the retrieval contract's text. It is a second implementation by the same author.

## Limitations

- **Redaction is rule-based.** It cannot guarantee that a bundle holds no secret. It finds known shapes and withholds lines conservatively:
  - GitHub, npm and Slack tokens, AWS access key IDs and JWTs;
  - private keys and `Authorization` values;
  - URL query strings, where signed URLs carry their signatures;
  - credentials in URLs, values assigned to names such as `password` or `token`, and e-mail addresses.

  It misses secrets with no recognizable shape. Keeping a failing step's lines back to its header also keeps that step's printed script and `env:` values, where such values can appear.
- **Line selection is keyword-based** and may miss the lines that explain a failure. Logs over 2 MiB are cut.
- **Inspections are mechanical.** An observation means a fixed pattern matched an included line. Omitted lines are not seen, other kinds of failure output are not recognized, and what redaction removed cannot match. A step header is cited only when every line from it to the observation is included. Even then it is only the nearest earlier header-shaped line, not proof that this step printed the line: output after a step that prints no such header is credited to the one before, and any process can print a header-shaped line.
- **Audit counts are pattern coverage.** They count lines matching the inspector's known patterns. Every pattern except step headers is also a selection signal, so a matching line is lost only to the line budget, its length or redaction. The counts do not measure how well the signals were chosen, diagnosis accuracy, or how much of the relevant evidence a bundle holds.
- **Checkout is not established.** The run's head commit is recorded as run metadata, never as what the job checked out. Matrix values and runner details stay unresolved.
- **Baseline candidates are a preview.** The checks compare run metadata, job names, job status and conclusion, and timestamps from one page of one search, in an order GitHub does not document. A `candidate` may still be unsuitable: its workflow file, job definition or matrix may differ, and whether its commit is an ancestor of the failed one is not checked.
- **A success artifact keeps more ordinary log lines than a bundle:** the first 40 lines, and the 3 lines after every step header, where a step's script, `with:` inputs and `env:` values appear. Values the redaction rules do not recognize stay in it.
- **A captured baseline is provisional.** It shows that a pinned pair passed fixed checks, not that the runs are comparable. A matching job name does not establish the same job. The commits' ancestry and the whole run's completion are not established.
- **A pair comparison is indeterminate.** It compares two documents whose log lines were selected by different rules.
  - A line with no equal line on the other side may still be among that side's omitted lines.
  - Lines are matched exactly, apart from the leading timestamp, so a line that differs only in a duration or an ID does not match. They are compared after redaction, so different secrets replaced by the same placeholder look equal.
  - Counts on the two sides are over differently selected lines. A count of 0 on a side that omitted lines does not show the log has no such line.
  - The same commit SHA does not mean the same checkout.
  - It does not rank differences or name a cause.
- **Source context is run-head context.**
  - The workflow file and npm files are read at each run's head commit, which is run metadata. A job can check out another commit or repository, or change files before using them, so a supplement does not show what a job used.
  - It reads no reusable workflow or action, and a lockfile need not match what was installed.
  - Workflows are read by indentation, not by a YAML parser. A workflow in another layout is still compared line by line, but without job and step names.
  - Files over 512 KiB are not read, and only `package-lock.json` versions 2 and 3 are compared.
- **A supplement keeps source text:** changed lines, dependency names and versions, and job, step and key names, after the bundle's rule-based redaction. A dependency name or value on a line that redaction changed is withheld whole, and such a line gets no digest; harmless names such as `js-tokens` trigger this too. Keep the supplement in `imports/`.
- **Retrieval matches words.**
  - BM25 ranks passages by the question's words, so evidence worded differently from the question ranks low or is not listed at all. In the synthetic evaluation, "Why did the test job crash?" did not list the heap error line at all.
  - A v1 view says when no passage of the evidence shares more than common words with a question, but a coincidental shared word, such as "version" in a question about a website, still lists cards as matches. Evidence that shares only common words with a question is marked as such although it can be relevant, as for "What ran out?" against a heap that ran out of memory. Among other matches, the marked card can be the relevant one.
  - A high score means shared, rare words, not that a passage explains the failure.
  - A view shows only what its inputs include. Lines omitted by selection or withheld are never retrieved, and a source passage is run-head context.
  - The evaluation is synthetic and small. Its labels were written by the coding agent that wrote the ranker, and several questions reuse exact identifiers from the evidence, which favours word matching. It is not evidence of real-world accuracy.
- **A view keeps copied text:** log lines and source text after the inputs' rule-based redaction, and the question. Keep it in `imports/`.
- **Producer claims.** A bundle's statements are the producer's claims. Nothing in a bundle proves that it came from GitHub. A supplement's and a view's statements are claims too: `-check` shows only that a document follows from the inputs it is given. A supplement made without any request, as the synthetic ones are, checks just as well. A view gives its inputs' evidence class and the number of requests the supplement records.
- **Live use so far:** one failed job in one public repository, seven times. The sixth also read one successful job of an earlier run in that repository, and the seventh read source files at both runs' head commits. One offline retrieval then ran, twice, on what they saved. Other repositories have not been tried.
  - 2026-11-08: `aftergreen-probe` without a credential. The job-log endpoint answered 403.
  - 2026-11-10: `aftergreen-probe -auth gh`, with an earlier version that sent the login on every API request, not only the job-log request. The log was downloaded, counted and discarded.
  - 2026-11-11 UTC: `aftergreen-collect -auth gh`. It wrote a bundle that both validators accept. Whether the selected lines show why the job failed was not checked.
  - 2026-11-13 UTC: `aftergreen-audit -auth gh -saved` on the same job and the bundle from 2026-11-11.
    - The log received had that bundle's byte count, line count and SHA-256.
    - The whole log has 3 lines that match the inspector's error and exit patterns, with 4 matches. All 3 are included, in the saved selection and in a fresh selection by the producer of that time, which are the same.
    - None of its 15 step-header lines is included, so no step header can be cited.
    - The producer has changed since (step spans, above). What it would select from this log has not been measured, because the log was not kept.
    - `aftergreen-inspect` on the saved bundle lists those 4 observations and no step header, and its verifier accepts the result.
    - Whether these lines explain the failure was not checked.
  - 2026-11-16 UTC: `aftergreen-candidates` without a credential, once, for the same job. It made 10 requests, all answered 200.
    - The failed job's name is unique among the attempt's 7 jobs.
    - GitHub reported 912 runs for the search. The preview listed the first 5, created 1 h 25 min to 2 h 5 min before the failed run, and all 5 were `candidate`.
    - Each had one job with the failed job's name that succeeded and completed before the failed attempt started.
    - That version did not check a job's status or its start time. The preview has changed since. It now also requires `job_timeline_coherent`, and it does not pass the time check when the failed job has no start time or its times do not place it within its own attempt (see the [collector guide](docs/collector.md#baseline-candidates)).
    - The saved times of the 5 jobs run from their attempt's start, through the job's start, to its completion, and the failed job started 4 seconds after its attempt. Their status was not saved, so what the current preview would report for them is not established.
    - All 5 were created on the date before the failed run's, so this does not show whether GitHub applied the time of day in the `created` filter.
    - No baseline was chosen and no log was read. Whether any of the 5 is comparable was not established.
  - 2026-11-16 UTC: `aftergreen-baseline -auth gh`, once, for the same failed job and one successful job of an earlier run, both given explicitly on the command line. It made 9 requests: 7 unauthenticated metadata requests, the authenticated job-log link and the download.
    - All 18 pairing checks passed, and so did the artifact's metadata check. In that version, the all-jobs check looked only at the other jobs' completion times. It now also requires each job's stated attempt, status and start time. Whether that run's other jobs meet it was not established, because their metadata was not kept.
    - The log was received complete: 182,130 bytes, 1,758 lines. The artifact holds 104 of the lines; the other 1,654 are outside the selected spans, and none was redacted.
    - The validator of that version accepted the artifact, and it is provisional. All 7 jobs of the successful attempt reported a completion time before the failed attempt started. Their status was not checked, so the artifact's job counts follow that version's rule, not the current contract's, which also requires the status `completed`. The current validator (`ValidateSuccessV0`), run offline on 2026-11-27 UTC, still accepts it: it compares the two declared counts, which are equal, and cannot see the jobs' status. Whether the whole run finished before then is unresolved, because the API reports no completion time for a run.
    - Checkout, matrix, commit ancestry and the workflow, manifest and lockfile contents are not established. Whether the two runs are comparable was not established. Whether the selected lines are useful was not checked.
  - 2026-11-28 UTC: `aftergreen-source -manifest package.json -lockfile package-lock.json`, once, for the same failed job and the baseline captured on 2026-11-16.
    - It made 11 unauthenticated requests, all answered 200. 59 of the 60 hourly requests remained when it started, and it could need at most 15.
    - All six files were read and checked against their Git IDs: the workflow file (1,553 bytes, 55 lines), `package.json` (7,455 bytes, 169 lines) and `package-lock.json` (346,896 bytes, 9,896 lines, lockfile version 3).
    - Each is byte for byte the same at the two head commits, so the supplement lists no difference. Both workflow files were read with their jobs and steps recognized. The supplement checks offline against its two inputs.
    - This shows only that these three files are the same at the two runs' head commits. It does not show what either job checked out, installed or ran, and it says nothing about the cause of the failure.
  - 2026-11-30 UTC: `aftergreen-retrieve`, offline, on the saved bundle, the baseline captured on 2026-11-16 and the supplement of 2026-11-28. The question was a generic one, written without reading the logs. No request was made.
    - It indexed 26 passages: 7 from the failed log (43 lines) and 19 from the baseline (104 lines). There were none from source files: each file was compared, but they are the same on both sides.
    - 11 passages matched the question and 10 were listed: 3 from the failed log and 7 from the baseline.
    - The view names both inputs as `collected_public`, and the supplement's 11 requests.
    - `-check` accepted the second view. A one-off script, not kept in the repository, found every card's lines in both views equal to the inputs' included lines.
    - It ran twice that day. The first view came from an earlier version, with three statements and no evidence class or source states, and the current `-check` reports it as `view_mismatch` at `/statements`. The figures above are from the second run, by the current version; the counts were the same.
    - The cards' text was not read, so whether any card is useful was not judged.

See [docs/collector.md](docs/collector.md) for the network policy, the credential boundary and the redaction rules.

## Layout

| Path | Contents |
| --- | --- |
| `contracts/` | Bundle contracts v0 and v1, success artifact contract v0, comparison contract v0, pair comparison contract v0, source context contract v0, retrieval contract v0, test cases, Go and TypeScript validators ([README](contracts/README.md)) |
| `collector/github` | GitHub client: probe, collection into a bundle, the collection behind the selection audit, the baseline candidate preview, the pinned baseline capture, and the source file requests |
| `collector/logbundle` | Log numbering, cleaning, redaction and selection into bundle v1 and the success artifact, and the selection audit |
| `collector/inspect` | Inspection of a v1 bundle, and its independent verification |
| `collector/markers` | The fixed line patterns the inspector and the audit share |
| `collector/compare` | Comparison of v0 bundles |
| `collector/pair` | Comparison of a failed v1 bundle with a success artifact captured for it, and its verification |
| `collector/source` | The source context supplement: line differences, the workflow's structure, npm dependency changes, kept text, the summary and the offline check |
| `collector/retrieve` | The retrieval view: passages, words, the BM25 ranking, cards, the summary and the offline check |
| `collector/privatefile` | Writing a private output file under a directory named `imports`, with mode 0600, for `aftergreen-source` and `aftergreen-retrieve` |
| `collector/cmd/` | `aftergreen-probe`, `aftergreen-collect`, `aftergreen-audit`, `aftergreen-candidates`, `aftergreen-baseline`, `aftergreen-inspect`, `aftergreen-compare`, `aftergreen-pair`, `aftergreen-source`, `aftergreen-retrieve`, `aftergreen-wasm` (the retriever compiled to WebAssembly for the web prototype), and the evaluator `aftergreen-retrieval-eval` |
| `eval/dev/` | Simulated development cases and their expected results |
| `eval/retrieval/` | The synthetic retrieval evaluation: inputs, evaluator-only labels, the report and a second implementation of the ranking |
| `web/` | The web prototype (Svelte 5, Vite, TypeScript): the synthetic demo and example, the view reader, the new-question page and its tests ([README](web/README.md)) |
| `.github/workflows/` | `pages.yml`, the GitHub Pages workflow for `web/`, which runs only when a person starts it and deploys once the owner, as the required reviewer, approves ([details](web/README.md#github-pages)) |
