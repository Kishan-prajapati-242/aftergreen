"""Recompute the evaluation's rankings from contracts/retrieval-v0.md.

A second implementation of the passages, tokens and BM25 ranking of
sections 2 to 4, written from the contract's text rather than from the Go
code. It reads the synthetic inputs in DIR/inputs and the rankings printed by
`aftergreen-retrieval-eval -rankings`, recomputes every question's ranking,
and reports each difference by question ID and card position. It uses only
the standard library and makes no request.

    python3 -I eval/retrieval/check_ranking.py eval/retrieval RANKINGS.json
    python3 -I eval/retrieval/check_ranking.py --matches eval/retrieval MATCHES-REPORT.json

With --matches it recomputes, for each question of DIR/matches.json, the full
ranking in the report of `aftergreen-retrieval-eval -matches`, and contract
v1's members: the question's function words, taken from the list in
contracts/retrieval-v1.md's own text, and content_matched, the number of
matched passages that share a word other than a function word.

Exit status: 0 when every ranking agrees, 1 when one differs, 2 for unusable
arguments.

Known gaps:

- Python's Unicode tables can differ from Go's for recently added
  characters, and a character whose full lowercase mapping has more than one
  character is lowered to that mapping's first character. The synthetic
  inputs are ASCII, so neither is exercised here.
- Both sides use IEEE 754 doubles, and the Go code keeps its own products
  from being fused. The two logarithms can still differ in the last bit on
  any processor: Python calls the platform's C library, and Go's math.Log is
  another implementation (assembly on amd64, compiled Go elsewhere, with fused
  multiply-adds on arm64). A rounded score can then differ by 1e-6, but only
  when it lies at a rounding boundary.
"""

import json
import math
import os
import re
import sys
import unicodedata
from decimal import ROUND_HALF_UP, Decimal

TIMESTAMP = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z ")
MARKER = re.compile(r"\[REDACTED:[a-z0-9]+(?:-[a-z0-9]+)*\]")
CASE = re.compile(r"case-[a-z]")
QUERY = re.compile(r"[a-z][0-9]{1,2}")
K1, B, PASSAGE_LINES, RANKED_K = 1.2, 0.75, 8, 50
INPUT_RANK = {"failed_bundle": 0, "success_artifact": 1, "source_context": 2}
SIDE_RANK = {"failed": 0, "baseline": 1}
KIND_RANK = {"log": 0, "workflow": 1, "manifest": 2, "lockfile": 3}


def tokens(text, log_line):
    """Section 3: timestamp, redaction markers, lower case, tokens."""
    if log_line:
        text = TIMESTAMP.sub("", text, count=1)
    text = MARKER.sub(" ", text)
    out, cur = [], []
    for ch in text:
        low = ch.lower()[:1] or ch
        cat = unicodedata.category(low)
        if cat.startswith("L") or cat == "Nd":
            cur.append(low)
            continue
        if 2 <= len(cur) <= 64:
            out.append("".join(cur))
        cur = []
    if 2 <= len(cur) <= 64:
        out.append("".join(cur))
    return out


def question_tokens(question):
    return sorted(set(tokens(question, False)), key=lambda t: t.encode("utf-8"))


def kept(value):
    """A supplement string is kept when it is a JSON string."""
    return value if isinstance(value, str) else None


def runs(numbers):
    """Section 2: segments of consecutive line numbers, cut into passages of 8."""
    numbers = sorted(numbers)
    segments = []
    for n in numbers:
        if segments and n == segments[-1][1] + 1:
            segments[-1][1] = n
        else:
            segments.append([n, n])
    for first, last in segments:
        start = first
        while start <= last:
            yield start, min(start + PASSAGE_LINES - 1, last)
            start += PASSAGE_LINES


def passages(failed, baseline, supplement):
    """Section 2, in its passage order."""
    out = []
    for doc, inp, side in ((failed, "failed_bundle", "failed"), (baseline, "success_artifact", "baseline")):
        log = [s for s in doc["sources"] if s["kind"] == "job_log"][0]
        if log.get("status") != "present":
            continue
        text = {line["n"]: line["text"] for line in log.get("lines", [])}
        for start, end in runs(text):
            toks = [t for n in range(start, end + 1) for t in tokens(text[n], True)]
            out.append((inp, side, log["id"], "log", start, end, toks))
    workflow = supplement.get("workflow", {})
    for side in ("failed", "baseline"):
        if workflow.get("status") != "compared":
            break
        text = {}
        for line in workflow.get("lines", []):
            if line["side"] == side and kept(line.get("text")) is not None:
                text[line["line"]] = line["text"]
        for start, end in runs(text):
            toks = [t for n in range(start, end + 1) for t in tokens(text[n], False)]
            out.append(("source_context", side, "workflow", "workflow", start, end, toks))
    for role, fields in (("manifest", ("section", "name")), ("lockfile", ("path",))):
        part = supplement.get(role, {})
        if part.get("status") != "compared":
            continue
        values = ("value",) if role == "manifest" else ("version", "resolved", "integrity")
        for change in part.get("changes", []):
            for side in ("failed", "baseline"):
                entry = change.get(side)
                if not entry:
                    continue
                strings = [kept(change.get(f)) for f in fields] + [kept(entry.get(f)) for f in values]
                toks = [t for s in strings if s is not None for t in tokens(s, False)]
                out.append(("source_context", side, role, role, entry["line"], entry["line"], toks))
    return [p for p in out if p[6]]


def rank(ps, question, function_words=frozenset()):
    """Section 4: BM25, rounding, ties and the first k; and contract v1's
    count of matched passages that share a word not in function_words."""
    q = question_tokens(question)
    n = len(ps)
    if n == 0:
        return [], 0, 0
    df = {}
    for p in ps:
        for t in set(p[6]):
            df[t] = df.get(t, 0) + 1
    avgdl = sum(len(p[6]) for p in ps) / n
    scored, content = [], 0
    for number, p in enumerate(ps):
        s = 0.0
        for t in q:
            tf = p[6].count(t)
            if tf == 0:
                continue
            idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
            s += idf * tf * (K1 + 1) / (tf + K1 * (1 - B + B * len(p[6]) / avgdl))
        s = float(Decimal(s * 1e6).quantize(Decimal(1), rounding=ROUND_HALF_UP)) / 1e6
        if s > 0:
            scored.append((-s, INPUT_RANK[p[0]], SIDE_RANK[p[1]], KIND_RANK[p[3]], p[4], number, s))
            if any(t in p[6] and t not in function_words for t in q):
                content += 1
    scored.sort()
    cards = []
    for item in scored[:RANKED_K]:
        p = ps[item[5]]
        cards.append([p[0], p[1], p[2], str(p[4]), str(p[5]), "%.6f" % item[6]])
    return cards, len(scored), content


def contract_function_words(path):
    """Contract v1 section 3.1's list, read from the contract's text."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    block = text.split("## 3.1 Function words", 1)[1].split("```text\n", 1)[1].split("```", 1)[0]
    words = set()
    for line in block.splitlines():
        words.update(line.partition(": ")[2].split())
    return frozenset(words)


def case_passages(directory, case, loaded):
    if case not in loaded:
        docs = []
        for part in ("failed", "baseline", "supplement"):
            with open(os.path.join(directory, "inputs", "%s-%s.json" % (case, part)), encoding="utf-8") as f:
                docs.append(json.load(f))
        loaded[case] = passages(*docs)
    return loaded[case]


def check_matches(directory, report_path):
    try:
        words = contract_function_words(os.path.join(directory, "..", "..", "contracts", "retrieval-v1.md"))
        with open(os.path.join(directory, "matches.json"), encoding="utf-8") as f:
            labels = {q["id"]: q for q in json.load(f)["questions"]}
        with open(report_path, encoding="utf-8") as f:
            report = json.load(f)
        loaded = {}
        if sorted(r["id"] for r in report["questions"]) != sorted(labels):
            raise ValueError("the report's questions are not matches.json's")
        for r in report["questions"]:
            if not CASE.fullmatch(r["case"]) or not QUERY.fullmatch(r["id"]) or labels[r["id"]]["case"] != r["case"]:
                raise ValueError("an unexpected case or question ID")
            case_passages(directory, r["case"], loaded)
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        print("check_ranking.py: unusable report, labels, contract or inputs", file=sys.stderr)
        return 2
    if len(words) != 206:
        print("check_ranking.py: the contract lists %d function words, not 206" % len(words), file=sys.stderr)
        return 2
    differences, cards = 0, 0
    for r in report["questions"]:
        ps = loaded[r["case"]]
        question = labels[r["id"]]["question"]
        mine, matched, content = rank(ps, question, words)
        listed = [t for t in question_tokens(question) if t in words]
        cards += len(mine)
        if (len(ps), matched, content, listed) != (r["passages"], r["matched"], r["content_matched"], r["function_words"]):
            differences += 1
            print("%s: %d passages, %d matched, content_matched %d and function words %s here; %d, %d, %d and %s in the report"
                  % (r["id"], len(ps), matched, content, listed, r["passages"], r["matched"], r["content_matched"], r["function_words"]))
        for i in range(max(len(mine), len(r["cards"]))):
            a = mine[i] if i < len(mine) else None
            b = r["cards"][i] if i < len(r["cards"]) else None
            if a != b:
                differences += 1
                print("%s: card %d is %s here and %s in the report" % (r["id"], i + 1, a, b))
    print("%d questions, %d cards and their v1 counts recomputed, %d differences" % (len(report["questions"]), cards, differences))
    return 1 if differences else 0


def main(argv):
    if len(argv) == 4 and argv[1] == "--matches":
        return check_matches(argv[2], argv[3])
    if len(argv) != 3:
        print("usage: check_ranking.py DIR RANKINGS.json | --matches DIR MATCHES-REPORT.json", file=sys.stderr)
        return 2
    try:
        with open(argv[2], encoding="utf-8") as f:
            rankings = json.load(f)
        loaded = {}
        for r in rankings:
            if not CASE.fullmatch(r["case"]) or not QUERY.fullmatch(r["query"]):
                raise ValueError("an unexpected case or query ID")
            if r["case"] not in loaded:
                docs = []
                for part in ("failed", "baseline", "supplement"):
                    with open(os.path.join(argv[1], "inputs", "%s-%s.json" % (r["case"], part)), encoding="utf-8") as f:
                        docs.append(json.load(f))
                loaded[r["case"]] = passages(*docs)
    except (OSError, ValueError, KeyError, TypeError):
        print("check_ranking.py: unusable rankings or inputs", file=sys.stderr)
        return 2
    differences, cards = 0, 0
    for r in rankings:
        ps = loaded[r["case"]]
        mine, matched, _ = rank(ps, r["question"])
        cards += len(mine)
        if len(ps) != r["passages"] or matched != r["matched"]:
            differences += 1
            print("%s: %d passages and %d matched here; %d and %d in the rankings" % (r["query"], len(ps), matched, r["passages"], r["matched"]))
        for i in range(max(len(mine), len(r["cards"]))):
            a = mine[i] if i < len(mine) else None
            b = r["cards"][i] if i < len(r["cards"]) else None
            if a != b:
                differences += 1
                print("%s: card %d is %s here and %s in the rankings" % (r["query"], i + 1, a, b))
    print("%d questions, %d cards recomputed, %d differences" % (len(rankings), cards, differences))
    return 1 if differences else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
