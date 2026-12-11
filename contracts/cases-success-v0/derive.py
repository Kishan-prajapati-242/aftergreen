"""Derives the evidence digest of each case file in this directory with an
implementation of the success artifact's evidence digest that shares no code with
the Go validator. A rejected case file carries a derived digest too, so that it
breaks only the rule its case names. The Go tests require the validator's
digest to equal the stored one for the accepted cases, and every case file's
stored digest to match its evidence members; they do not run this script.

Run from the repository root:

    python3 -I contracts/cases-success-v0/derive.py          # check the stored digests
    python3 -I contracts/cases-success-v0/derive.py --write  # store them

Standard library only. It reads only the case files next to it.
"""
import hashlib
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TAG = b"aftergreen.success.evidence.v0\n"
MEMBERS = ["schema", "evidence_class", "status", "collection", "redaction", "selection",
           "failed_reference", "run", "run_completion", "sources"]
FILES = ["valid-collected-success.json", "valid-simulated-success.json", "reject-job-log-missing.json",
         "reject-jobs-completed-under-listed.json"]
DIGEST_RE = re.compile(r'("evidence_sha256": ")([0-9a-f]{64}|DIGEST)(")')


def enc(v, out):
    # The evidence digest's encoding: objects with members sorted by the UTF-8 bytes
    # of their names, then arrays, strings and integers. No booleans or null.
    if isinstance(v, bool) or v is None:
        raise ValueError("booleans and null have no encoding")
    if isinstance(v, dict):
        out.append(b"d")
        for name in sorted(v, key=lambda s: s.encode("utf-8")):
            enc_str(name, out)
            enc(v[name], out)
        out.append(b"e")
    elif isinstance(v, list):
        out.append(b"l")
        for item in v:
            enc(item, out)
        out.append(b"e")
    elif isinstance(v, int):
        out.append(b"i" + str(v).encode("ascii") + b"e")
    elif isinstance(v, str):
        enc_str(v, out)
    else:
        raise ValueError("unexpected value " + type(v).__name__)


def enc_str(s, out):
    b = s.encode("utf-8")
    out.append(b"s" + str(len(b)).encode("ascii") + b":" + b)


def digest(doc):
    e = {name: doc[name] for name in MEMBERS}
    out = []
    enc(e, out)
    return hashlib.sha256(TAG + b"".join(out)).hexdigest()


def main():
    write = sys.argv[1:] == ["--write"]
    if sys.argv[1:] not in ([], ["--write"]):
        sys.exit("usage: derive.py [--write]")
    bad = 0
    for name in FILES:
        path = os.path.join(HERE, name)
        text = open(path, encoding="utf-8").read()
        doc = json.loads(text)
        want = digest(doc)
        found = DIGEST_RE.findall(text)
        if len(found) != 1:
            sys.exit(name + ": expected exactly one evidence_sha256 member")
        have = found[0][1]
        if write and have != want:
            text = DIGEST_RE.sub(lambda m: m.group(1) + want + m.group(3), text)
            open(path, "w", encoding="utf-8").write(text)
            print(name + ": stored " + want)
        elif have != want:
            print(name + ": stored " + have + ", derived " + want)
            bad += 1
        else:
            print(name + ": " + want)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
