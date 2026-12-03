# Retrieval evaluation (synthetic)

This is a small, synthetic evaluation of the BM25 baseline of `aftergreen-retrieve` ([contracts/retrieval-v0.md](../../contracts/retrieval-v0.md)). It checks whether labeled evidence spans rank near the top of the view for a question. It does not measure diagnosis: the evaluation has no answers, only labeled spans.

| Path | Contents | Who reads it |
| --- | --- | --- |
| `inputs/` | three cases, each with a failed bundle v1, a baseline success artifact and a source context supplement. The logs, sources, repository and identifiers are invented. The files are built by the Go producers (`TestEvalInputs` in `collector/retrieve/eval_test.go`), and the test fails if a stored file differs from what the producers build | the product, the evaluator and tests |
| `queries.json` | the questions, each with its relevant spans, a note on each span, a diagnosis name for each case, and seven negative cases | the evaluator and tests only |
| `report.json` | the evaluator's output for these files. `TestStoredReportIsCurrent` fails when it is out of date | anyone |
| `check_ranking.py` | a second implementation of the passages, tokens and ranking, written from the contract text, which recomputes every ranking; with `--matches`, also contract v1's two members | anyone |
| `matches.json` | 47 questions with and without useful evidence in the same cases, each with a category, an expected outcome, relevant spans and a reason ([below](#no-match-labels)) | the evaluator and tests only |
| `matches-report.json` | the evaluator's `-matches` output for these files. `TestStoredMatchesReportIsCurrent` fails when it is out of date | anyone |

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

## No-match labels

`matches.json` checks what a view says when the files hold no useful evidence for a question. Contract v1 ([retrieval-v1.md](../../contracts/retrieval-v1.md)) ranks as v0 does, and also counts the matched passages that share a word other than a function word with the question.

**How the labels were made:**

- **Who wrote them.** The coding agent that wrote the ranker and this change wrote the 47 questions and their labels from the inputs' included lines and kept source. No person has reviewed them.
- **What was known before labeling.** The file itself says this:
  - m1 is the question whose v0 view prompted the change.
  - m37 shares only the word that m1 shares, so its v0 view is m1's.
  - m2 and m12 each share one word that the agreement set asks alone.
  - m45 rephrases queries.json's c2.
  - No other question had been ranked when it was labeled. That is the agent's own record, which this repository cannot show.
- **The second agent's reviews.** A second agent reviewed the labels twice before any result. Its reviews changed seven reasons and several spans, replaced two questions and added eleven.
- **The list change.** The function-word list grew from 198 to 206 words before any result, after the design reviewer found the omission of "on", "with" and "if" inconsistent; the second agent had found m3's category false without them. After the results, only that attribution in the file's `about` text was corrected; no question, label, span or category changed. An agent's review is not validation.
- **Categories.** Each question's category, defined in the file, says what it was written to test:
  - questions about something outside the evidence that share only function words with it, share a coincidental other word, or share no word;
  - technical questions;
  - short commands and codes;
  - vague questions that have evidence;
  - German questions;
  - questions whose evidence shares only function words with them.
- **The category check.** Before anything is ranked, `TestMatchCategories` (`collector/retrieve`) checks the categories that are defined by shared words: the three outside categories, `listed_word_evidence` and `mixed`. It reads the words each question shares with its case.

**Outcomes.** A view's outcome is one of three:
- `no_match`: no passage matched;
- `common_words_only`: in v1 only, every matched passage shares only function words with the question;
- `listed`: anything else.

The outcome is right for a question without useful evidence when it is `no_match` or `common_words_only`. It is right for one with useful evidence when it is `listed` and a card of the default view hits a relevant span.

**What the counts are.** Every outcome in both versions, and whether it is right, follows from which words a question shares with the files. No question matched more than 9 passages, so the default view listed every match. The table of shared words, made before anything was ranked, therefore fixed every count below. So the counts check that the specified behaviour is implemented on questions the author chose. They restate that choice. They say nothing about ranking quality, or about a benefit for the questions people ask.

| Questions | Number | v0 right | v1 right |
| --- | --- | --- | --- |
| Outside the evidence, sharing only function words | 13 | 0 | 13 |
| Outside the evidence, sharing another word | 7 | 0 | 0 |
| Outside the evidence, sharing no word | 3 | 3 | 3 |
| Technical, and short commands or codes | 15 | 15 | 15 |
| Vague, with evidence | 4 | 2 | 0 |
| German, one without evidence and one with | 2 | 0 | 1 |
| Evidence that shares only function words (two alone, one among other matches) | 3 | 3 | 1 |
| All (by construction) | 47 | 23 | 33 |

- **Right only in v1: 14 questions.** These are the 13 outside questions that share only function words, and a German question that shares only "in".
- **Wrong only in v1: 4 questions.** These are "Why is it not working?", "What is not right here?", "What ran out?" and "Which step had a with block?". Their evidence shares only listed words ("not", "is", "out", "with"). The right card is still listed first, but marked, and above it the page says that these inputs gave no matching evidence beyond common words.
- **The mixed question, counted right in v1.** For "Did the job run out of anything?", v1 marks the evidence card, the heap error at rank 1, as sharing only common words. It leaves unmarked the four cards below it, which share "job" or "run" with the question and hold nothing about running out. The rule fixed beforehand counts this question right, because the right card is listed. Under a rule that gives no credit for a card v1 marks, v1 would be right on 32 and wrong where v0 is right on 5.
- **Marked cards.** 6 relevant cards are marked: every evidence card of the five questions whose evidence shares only listed words (one each for m12, m24, m44 and m45, and two for m47). The other 22 relevant cards share another word, so they could not be marked. Of all 67 cards marked in default views, the other 61 are not labeled relevant: 52 in questions without useful evidence, 8 in technical questions and 1 in m47.
- **Why marks can mislead.** In CI logs a function word can be the most specific word a question shares. "out" and "of" are rare in case C, so BM25 ranks the heap error first, and v1 then marks that same card.
- **Wrong in both: 10 questions.**
  - 7 share a coincidental word, such as "version" for a website or "memory" for a database;
  - 2 vague questions share no word;
  - the German build question's evidence passage shares no word with it.
- **Integrity checks.** v1's cards equal v0's in all 188 views built, and every view passes `Check`. Every forgery of v1's own members was detected.
- **Other question sets.** v1 gives no `common_words_only` outcome on queries.json's 12 questions or on the 9 demo questions. Each of them shares another word with its case, so this confirms the implementation, not safety. The 177 agreement questions are unlabeled; their v1 views agree between native Go and WebAssembly.

Run it:

```sh
(cd collector && GOTOOLCHAIN=local go run ./cmd/aftergreen-retrieval-eval -matches ../eval/retrieval)
python3 -I eval/retrieval/check_ranking.py --matches eval/retrieval eval/retrieval/matches-report.json
```

The second command recomputes each question's ranking and v1's two members, reading the function-word list from the contract's text.

It cannot measure how often real questions share only function words with real logs, or how often a relevant passage does. Real logs share many more words with most questions. "on" and "if" occur in no case's indexed text, and two German questions only sample other languages.

## What this cannot measure

- Real-world retrieval or diagnosis accuracy. The cases are invented, short and clean. With twelve questions, each one moves an average by a twelfth.
- Agreement between independent annotators. The coding agent that wrote the ranker wrote the labels, and no person has reviewed them.
- Neutral wording. Several questions reuse exact identifiers from the evidence, such as a package name or an environment variable, which favours word matching, so the numbers are likely optimistic.
- What selection lost. Omitted and withheld lines are never indexed or labeled.
- Whether a person or a model would reach a right answer from the cards, or how quickly.
- Questions worded differently from the evidence, beyond a few samples. BM25 matches words, not meaning.
- Ranking on long, noisy real logs, whose term statistics differ from these cases.

These files are public, so they cannot serve as a held-out test set.
