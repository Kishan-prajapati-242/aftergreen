# Aftergreen

Aftergreen reads the log of a failed GitHub Actions job and tells you why it failed. It points to the log lines that back up the answer, and it checks those line numbers before showing them to you.

It runs on Gemma 4 (26B), an open-weight model that runs on a laptop through Ollama, so no paid API is involved. It can also search how the same repository fixed similar failures before.

The demo at [kishan-prajapati-242.github.io/aftergreen](https://kishan-prajapati-242.github.io/aftergreen/) is an older prototype. It ranks evidence from made-up logs and doesn't run the diagnosis described here. A hosted version of the diagnosis is in progress.

## Results

[LogDx-CI](https://github.com/eyuansu62/LogDx) is a public benchmark of 35 real CI failures. A fixed script does the scoring; no model grades the answers. I tuned on 8 of the cases and report the other 27. I didn't open their answers, scores or model output while tuning, but I had seen their names and how much of their evidence an earlier selector kept.

| Setup | Model | Score on the 27 test cases |
| --- | --- | --- |
| End of the log only | Gemma 4 26B | 0.490 |
| First version of the selector | Gemma 4 26B | 0.512 |
| Error-focused selector (current) | Gemma 4 26B | **0.605** |
| LogDx-CI published, end of the log | Claude Haiku 4.5 | 0.607 |
| LogDx-CI published, end of the log | Claude Sonnet 4.6 | 0.612 |
| LogDx-CI published, end of the log and grep | gpt-5-mini | 0.631 and 0.633 |
| LogDx-CI published, grep | Claude Sonnet 4.6 | 0.658 |
| LogDx-CI published, agent | Claude Sonnet 4.6 | 0.738 |

The published runs also had each case's metadata (case ID, repository, framework, workflow and job name), and that often hints at the failure. Aftergreen gets the raw log and nothing else. These scores use the log alone; the failure memory below isn't part of them yet.

Scores move between runs. Individual cases shifted by 0.05 on average, and rerunning only the two test cases whose answers had been cut off raised it to 0.646. So read 0.605 against 0.607 as a tie, not a win.

## How it works

1. **Prepare.** `aftergreen-logprep` (Go) removes control characters, redacts secrets such as tokens and private keys, and numbers every line.
2. **Select.** A failed job's log can run to tens of thousands of lines. The selector keeps the start and end of the log, plus a window around each failure signal: compiler errors, failing tests, non-zero exit codes, panics, test summaries. On the test cases it kept 87% of the lines that hold the actual evidence. Keeping just the end of the log managed 79%.
3. **Diagnose.** The model answers in JSON: a failure category, the root cause, a suggested fix and the line numbers it relied on.
4. **Check citations.** Each cited line number is matched against the lines the model was shown. A citation that doesn't match is dropped.

### Failure memory

When a job fails, there's a good chance the same repository has hit something like it before, and the fix is in its history.

- I scanned more than 55,000 workflow runs across 20 open-source repositories (Vite, Vue, Svelte, Astro, Django, Pydantic, Ruff, Hugo, Rails, Bevy and others). That turned up 452 cases where a job failed and a later run of the same job passed. Not all of them are real fixes: some failures were flaky and passed on a rerun.
- The local model wrote a short record for each case: the symptom, the cause and the fix. That's 386 records after removing duplicates. In a spot check of 20, the cause was right in 14, partly right in 3 and wrong in 3.
- Search combines keyword ranking (BM25) with embeddings (Qwen3-Embedding 0.6B), merged by reciprocal rank fusion. A search only sees fixes from before the failure being diagnosed, so the answer can't leak in.
- In a rough check with no time filter, the top five results held a failure of the same kind from the same repository for 64% of queries. Random picks did that 11% of the time.

Whether the memory makes the diagnosis itself better hasn't been measured yet. That's the next evaluation: 47 recent failures from five repositories that weren't used for tuning or for the checks above.

## Run it

You need Go 1.27.3 or later, Node 22.18 or later, Python 3 and [Ollama](https://ollama.com). The model is a 16 GB download, and I run it on a MacBook Pro with 48 GB of memory.

```sh
ollama pull gemma4:26b
ollama pull qwen3-embedding:0.6b
git clone https://github.com/eyuansu62/LogDx ~/aftergreen-data/LogDx

cd rag
npm install
node cli/run-logdx.ts --method aftergreen-select-v2 --split test --run first-try
```

The first run builds the Go log-prep tool. The scores come from LogDx-CI's own script.

To build a failure memory, you need the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`):

```sh
node cli/mine.ts --repo vitejs/vite --max-pairs 20
node cli/memory-records.ts
node cli/memory-build.ts
node cli/memory-search.ts --pair OWNER__REPO__RUNID
```

Mined logs, records and model output go to `imports/`, which git ignores.

## Tests

```sh
(cd collector && go test ./...)
(cd contracts/go && go test ./...)
(cd contracts/ts && node --test)
(cd rag && npm test && npm run check)
(cd web && npm install && npm test)
(cd worker && npm install && npm test)
```

## Layout

| Folder | What's in it |
| --- | --- |
| `collector/` | Go: fetching job logs, cleaning and redaction, line selection, comparing a failed run with a passing one, BM25 retrieval, WebAssembly builds |
| `rag/` | TypeScript: the diagnosis pipeline, the LogDx-CI runner, the miner and the failure memory |
| `contracts/` | The JSON formats shared by the Go and TypeScript code, with validators and test cases |
| `web/` | The Svelte web app behind the demo |
| `worker/` | Cloudflare Worker for the hosted version: GitHub sign-in, saved investigations, log reads. Not deployed yet |
| `eval/` | Small synthetic test sets for the older comparison and retrieval code |

## Next

- Agent mode: the model searches and reads the log with a few read-only tools before it answers.
- The evaluation on 47 fresh failures, with and without the failure memory.
- A hosted version on Cloudflare's free tier, running the same Gemma 4 model.

## Data and license

Benchmark numbers use [LogDx-CI](https://github.com/eyuansu62/LogDx) (data CC BY 4.0, code Apache 2.0). None of its data is copied into this repository. The code here is under the MIT license.
