# Investigation retrieval contract v1

Version string `aftergreen.retrieval.v1`. This contract is normative. It is implemented by the Go package `collector/retrieve` (`BuildV1`; `Check` checks views of either version), by `aftergreen-retrieve -schema aftergreen.retrieval.v1`, and by the web prototype's new-question page, which runs that Go code compiled to WebAssembly. The synthetic evaluation in `eval/retrieval/` measures it; nothing in that directory is read by the command.

- **Relation to v0.** v1 is contract v0 (`retrieval-v0.md`) with the changes below. Where this document is silent, v0 applies. Contract v0, its views, its summary and its check are unchanged, and `aftergreen-retrieve` writes v0 unless it is asked for v1.
- **The same ranking.** For the same inputs, question and `k`, a v1 view holds the same passages, index, scores, ranking and cards as the v0 view, when both can be written. A v1 view is larger by its fifth statement and two members: a few hundred bytes for most questions, and at most about 1.4 KB. So near the 4 MiB limit only the v0 view may fit.
- **What it adds.** A v0 view ranks every passage that shares any token with the question, including words such as "the", and lists the first `k`. A v1 view also says which of the question's tokens are function words (section 3.1), and how many matched passages share any other token with the question (section 6). Nothing is removed or reordered.

## 3.1 Function words (`aftergreen.function-words.1`)

A question token (section 3) is a **function word** when it is on this list: 206 English words of closed word classes. The list changes only with a new contract version. It has no part in passages, tokens, scores or ranking.

```text
determiners: all an another any both each either every few her his its many more most much my neither no other our several some such that the their these this those your
pronouns: anybody anyone anything everybody everyone everything he hers herself him himself it itself me mine myself nobody none nothing ours ourselves she somebody someone something theirs them themselves they us we you yours yourself yourselves
wh-words: how however what whatever when whenever where wherever which whichever who whoever whom whose why
prepositions: about above across after against along among around at before behind below beneath beside between beyond by despite down during except for from in inside into near of off on onto out outside over since than through throughout till to toward towards under underneath unlike until up upon via with within without
conjunctions: although and as because but if nor once or so though unless whereas whether while yet
auxiliary and modal verbs: am are be been being can cannot could did do does doing had has have having is may might must ought shall should was were will would
negation and contraction parts: ain aren couldn didn doesn don hadn hasn haven isn ll mightn mustn needn not oughtn re shan shouldn ve wasn weren won wouldn
pro-forms: anywhere everywhere here nowhere somewhere there
```

- **Contraction parts** are listed because section 3 splits "don't" into "don" and a one-letter "t", which is dropped.
- **Open-class words are not listed,** even common ones such as "also", "just", "only", "then" or "like".
- **A listed word can still be what a question needs:**
  - "if" or "on" of a workflow's `if:` or `on:` line;
  - "in" of a shell loop;
  - "so" of a shared library's name;
  - "us" of a cloud region;
  - npm packages such as `which` and `once`.
- **The list is English.** A word of another language, or an identifier, that is spelled like a listed word counts as one; German "was", "in" and "an" are examples.

## 5. Cards

Unchanged. A card whose `matched_terms` all appear in `question.function_words` shares only function words with the question.

## 6. The view

Members as in v0, except:

| Member | Content |
| --- | --- |
| `schema` | `"aftergreen.retrieval.v1"` |
| `statements` | the five statements of section 8 |
| `question` | `{text, tokens, function_words}`. `function_words` are the question's tokens that are function words (section 3.1), in byte order. It is always written, as `[]` when there are none |
| `ranking` | `{matched, listed, content_matched}`. `content_matched` is the number of matched passages, listed or not, that contain at least one question token that is not a function word. A matched passage is one whose rounded score is above 0 (section 4). It is always written, `0` included |

- **What follows from the definition:**
  - `content_matched` is at most `matched`;
  - it equals `matched` when `function_words` is empty;
  - it is 0 when every token is a function word;
  - it does not depend on `k`.
- **A view whose `matched` is above 0 and `content_matched` is 0** shares only function words with the question: no passage of its inputs holds any other of its words.

**The summary** of a v1 view is `aftergreen.retrieval-summary.v1`. It holds:
- the members of summary v0 (section 6 there);
- v1's statements;
- `question_function_words`, the number of the question's function words, placed after `question_tokens`;
- `content_matched`, among the ranking counts.

Like v0's summary, it holds no question text, token, path, line text, field or term. Inputs that give no v1 view give the same refusal, in summary v1. A v0 view's summary is unchanged.

## 7. The check

`-check` rebuilds a view in the version its `schema` names, v0 or v1, from the three inputs and the view's own question and `k`. It compares the bytes, with the outcomes of v0's section 7, and prints the version it checked. A view it cannot read, such as one over 4 MiB, is reported under v0.

- **Wrong schema:** a view whose `schema` is neither version is `view_invalid`.
- **Changed v1 members:** a v1 view whose `function_words` or `content_matched` was changed fails with `view_mismatch` at `/question` or `/ranking`.
- **Relabelled version:** a view relabelled as the other version fails at `/statements`.
- **No `-schema`:** `aftergreen-retrieve -check` takes no `-schema`. A view is checked in the version it names.

## 8. Statements

Every v1 view, and the summary of a written v1 view, holds v0's four statements, then:

5. "Function words such as \"the\" and \"what\" count in the ranking as every word does. A passage that shares only function words with the question can still be listed, but that is not evidence that it bears on the question."

## 9. What a v1 view does not establish

What a v0 view does not establish (section 9 there), and:

- **That a passage sharing another word bears on the question.** A word other than a function word can be shared by coincidence, as "version" is shared with a question about a website.
- **That a passage sharing only function words does not bear on it.** Such a passage can hold the evidence that a question in other words would find.
- **That a question has no answer elsewhere,** when its inputs share only function words with it. A view describes only its inputs.
