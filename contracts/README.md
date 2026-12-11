# Contracts

These are the JSON formats that pass between Aftergreen's Go and TypeScript code. The validators are the source of truth for the bundles, the success artifact and the account API, and the Go package that writes each of the other formats is the source of truth for it (`collector/compare`, `inspect`, `pair`, `source` and `retrieve`). Each version has test cases with expected results, and the Go and TypeScript validators must agree on every case they share.

| Format | What it holds |
| --- | --- |
| Bundle v0 | Simulated evidence, used for development |
| Bundle v1 | One failed job collected from a public repository: selected log lines with their original line numbers, after redaction |
| Bundle v2 | Bundle v1 for a log read through the hosted site |
| Success artifact v0 | A passing job captured as the baseline for one failed job |
| Comparison v0 | Comparison result for a v0 bundle |
| Inspection v0 | Mechanical observations about a v1 bundle (error markers, exit lines, step headers), each with line numbers |
| Pair comparison v0 | Differences between a failed v1 bundle and its baseline |
| Source context v0 | Differences in the workflow file and npm files between the two runs' commits |
| Retrieval v0, v1 | Passages ranked by BM25 for one question, with cited line spans |
| Account API v0 | Request and response shapes for the hosted Worker |

- `go/`: the Go validators (`aftergreen/contracts`) and the `aftergreen-validate` command. Standard library only.
- `ts/`: the TypeScript validators. No dependencies; they run on Node 22.18's built-in type stripping.
- `cases*/`: test cases, with a `manifest.json` that gives each case's expected result. The inspection cases have no manifest; their expected results are in `expected/`.

```sh
(cd go && go test ./...)
(cd ts && node --test)
```
