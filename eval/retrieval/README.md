# Retrieval evaluation (synthetic)

This is a small, synthetic evaluation of the BM25 baseline of `aftergreen-retrieve` ([contracts/retrieval-v0.md](../../contracts/retrieval-v0.md)). It checks whether labeled evidence spans rank near the top of the view for a question. It does not measure diagnosis: the evaluation has no answers, only labeled spans.

| Path | Contents | Who reads it |
| --- | --- | --- |
| `inputs/` | three cases, each with a failed bundle v1, a baseline success artifact and a source context supplement. The logs, sources, repository and identifiers are invented. The files are built by the Go producers (`TestEvalInputs` in `collector/retrieve/eval_test.go`), and the test fails if a stored file differs from what the producers build | the product, the evaluator and tests |
| `queries.json` | the questions, each with its relevant spans, a note on each span, a diagnosis name for each case, and seven negative cases | the evaluator and tests only |
| `report.json` | the evaluator's output for these files. `TestStoredReportIsCurrent` fails when it is out of date | anyone |
| `check_ranking.py` | a second implementation of the passages, tokens and ranking, written from the contract text, which recomputes every ranking | anyone |

The case IDs are neutral, and the inputs carry no label. The evaluator passes `retrieve.Build` only the three inputs, the question and `k`. It refuses to run if a case's diagnosis name appears in any input or question, as a whole phrase. That check is weak: single words of a name can still appear, as they do in the evidence. A test checks that the product's code never names the label file.

## How the labels were made

The questions and spans were written by the coding agent that also wrote the ranker, from the inputs' included lines and kept source. No person has reviewed them.

- By the agent's own record, the relevance labels were written before the ranker was first run on these questions and have not changed since. That record is not in this repository, so the order cannot be checked here.
- After the first review, the negative cases n1 and n3 were revised. The third case's baseline also gained a withheld block, placed after every labeled line, so that no labeled line moved.
- A relevant span names an input, side, source and original line span. It covers only lines that the inputs include, which the evaluator checks before ranking anything.
- Evidence that the producers did not include, such as setup lines omitted by selection, is not labeled, because no view can show it.

## Measures

- A card **hits** a relevant span when its input, side and source match and its line span overlaps the span.
- **Recall@k**, for k = 1, 3, 5 and 10, is the share of a question's relevant spans hit by the first k cards, averaged over questions.
- **MRR@10** averages 1 / the rank of a question's first hit, counting 0 when there is no hit in the first 10.
- **Failures at the default k** lists every relevant span that the default view (10 cards) does not show.

Ranks come from views with k = 50. The evaluator also checks that each view:

- is built identically twice;
- passes `retrieve.Check`;
- lists, at the default k, the first 10 cards of the k = 50 view;
- cites lines whose text equals the inputs' included lines, and entries whose fields equal a changed entry at that line. This is checked by reading the inputs separately from the retrieve package.

## Negative cases

| ID | Kind | Expected |
| --- | --- | --- |
| n1 | withheld lines | no card covers the key block withheld between two included lines of the third case's baseline |
| n2 | redaction marker | a word found only inside an inline redaction marker matches nothing |
| n3 | omitted lines | no card covers the failed job's setup lines, which were omitted by selection |
| n4 | across a gap | no card covers or crosses the omitted lines between two included error regions |
| n5–n7 | mismatched inputs | a baseline from another case, a supplement from another case, and swapped inputs are refused with the named code |

A case with a forbidden span also needs a listed card of the same source next to that span. Otherwise it would pass without testing anything, so it fails. n1, n3 and n4 ask questions whose words appear in the lines next to their spans, on at least one side; n1 and n3 reach both sides. A passage that crossed the span would hold those lines, so it would be listed and caught. The failed log of the third case also has a withheld key block, but it lies between omitted lines, so no card can be next to it.

The evaluator also forges the default view of each of the twelve questions in nine ways: edited line text, a widened span, a swapped side, a raised score, an invented line, changed coverage, a dropped card, swapped card order, and a statement rewritten to call scores probabilities. It counts how many `retrieve.Check` reports as `view_mismatch`.

## Run it

From the repository root, with no network:

```sh
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieval-eval ../eval/retrieval)
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieval-eval -rankings ../eval/retrieval) > "${TMPDIR:-/tmp}/aftergreen-rankings.json"
python3 -I eval/retrieval/check_ranking.py eval/retrieval "${TMPDIR:-/tmp}/aftergreen-rankings.json"
```

The first command prints the report. It exits 0 when every negative case, forgery and citation check holds, and 1 when one does not. A missed relevant span is a measurement, not an error. The last command prints the number of questions and cards it recomputed, and any difference. Its known gaps are listed at the top of the script. One of them: a score at a 6-decimal rounding boundary can differ between the two implementations, because Python's logarithm (the platform's C library) and Go's can differ in their last bit.

After a deliberate change to the producers or the ranker, rebuild the inputs or the report. Review the diff before keeping it:

```sh
(cd collector && GOTOOLCHAIN=local go test ./retrieve -run TestEvalInputs -update-eval)
(cd collector && GOTOOLCHAIN=local go test ./cmd/aftergreen-retrieval-eval -run TestStoredReportIsCurrent -update-report)
```

## What this cannot measure

- Real-world retrieval or diagnosis accuracy. The cases are invented, short and clean. With twelve questions, each one moves an average by a twelfth.
- Agreement between independent annotators. The coding agent that wrote the ranker wrote the labels, and no person has reviewed them.
- Neutral wording. Several questions reuse exact identifiers from the evidence, such as a package name or an environment variable, which favours word matching, so the numbers are likely optimistic.
- What selection lost. Omitted and withheld lines are never indexed or labeled.
- Whether a person or a model would reach a right answer from the cards, or how quickly.
- Questions worded differently from the evidence, beyond a few samples. BM25 matches words, not meaning.
- Ranking on long, noisy real logs, whose term statistics differ from these cases.

These files are public, so they cannot serve as a held-out test set.
