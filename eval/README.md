# Synthetic test sets

These are small, made-up test sets for the older comparison and retrieval code. None of them comes from a real GitHub run, and they're public, so they only work as development checks, not as an evaluation. The real benchmark numbers are in the main README.

- `dev/`: twelve simulated cases. `bundles/` holds the inputs, and `sidecars/` holds the expected comparison results. Sidecars are for tests only and must never reach the product or a model.
- `retrieval/`: three invented failures, with questions and labels for which lines answer each one. The labels were written along with the ranker, by the same author, and no independent reviewer has checked them.

From the repository root:

```sh
(cd collector && go run ./cmd/aftergreen-retrieval-eval ../eval/retrieval)
```

This prints the retrieval report. It exits with 1 if a negative case, forgery check or citation check fails.
