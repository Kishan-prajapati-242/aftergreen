#!/usr/bin/env python3
"""Recompute the expected results of the source context cases.

A second implementation of contracts/source-context-v0.md, written by the
author of the Go code from the same reading of the contract: it checks the
stored results against another implementation, not against the contract
itself. For every case in manifest.json it derives the files, workflow,
manifest and lockfile members from the synthetic sources and compares them
with the stored expected file. It needs only the Python standard library:

    python3 -I contracts/cases-source-context-v0/check.py

Redaction is not reimplemented. Each kept string must equal its cleaned
source text, except on the lines a case declares, for a role and side,
redacted or withheld. A declared redacted workflow line must hold a
[REDACTED: marker, a withheld line must be withheld, a name or value on a
declared line is withheld, a declared line has no digest, and no declared
secret may appear anywhere in the expected file.
"""
import hashlib
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROLES = ["workflow", "manifest", "lockfile"]
SIDES = ["failed", "baseline"]
NAMES = {"workflow": "workflow.yml", "manifest": "package.json", "lockfile": "package-lock.json"}
MAX_WORKFLOW_LINES, MAX_HUNKS, MAX_LINES, MAX_STEPS = 2000, 200, 400, 200
MAX_MANIFEST, MAX_LOCKFILE, MAX_KEPT = 400, 500, 2048
SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
PKG_STRINGS = ["version", "resolved", "integrity"]
REDACTED = object()  # an expected kept string that must hold a redaction marker


def sha256(b):
    return hashlib.sha256(b).hexdigest()


def git_blob(b):
    return hashlib.sha1(b"blob %d\0" % len(b) + b).hexdigest()


def number_lines(data):
    """Split on LF; a CR directly before an LF is dropped; a final LF starts no line."""
    if not data:
        return []
    parts = data.split(b"\n")
    ends = data.endswith(b"\n")
    if ends:
        parts.pop()
    out = []
    for i, p in enumerate(parts):
        if (i < len(parts) - 1 or ends) and p.endswith(b"\r"):
            p = p[:-1]
        out.append(p)
    return out


class Source:
    def __init__(self, raw):
        self.raw = raw
        self.bom = raw.startswith(b"\xef\xbb\xbf")
        self.data = raw[3:] if self.bom else raw
        try:
            self.data.decode("utf-8")
            self.utf8 = True
        except UnicodeDecodeError:
            self.utf8 = False
        self.lines = number_lines(self.data)


def clean(s):
    """The cleaning of a kept string, for the controls the synthetic sources can hold."""
    return "".join(ch for ch in s if not ((ord(ch) < 32 and ch != "\t") or 0x7F <= ord(ch) <= 0x9F))


class Keeper:
    """Expected kept strings of one role and side (section 5). Lines too long to
    scan are found from the source itself; redacted and withheld lines are
    declared by the case."""

    def __init__(self, redacted, withheld, src=None):
        self.redacted, self.withheld = set(redacted), set(withheld)
        self.long = set()
        if src is not None and src.utf8:
            self.long = {i + 1 for i, l in enumerate(src.lines) if len(clean(l.decode("utf-8")).encode("utf-8")) > MAX_KEPT}

    def line(self, n, raw):
        if n in self.withheld:
            return {"withheld": "redacted"}
        if n in self.redacted:
            return REDACTED
        return self.text(raw.decode("utf-8"))

    def clean(self, n):
        """A line is kept whole and unchanged; only then is its digest given."""
        return n not in self.withheld and n not in self.redacted and n not in self.long

    def name(self, s, n):
        """A job ID or key name: withheld only when its line is withheld."""
        return {"withheld": "redacted"} if n in self.withheld else self.text(s)

    def value(self, s, *lines):
        """A step's name, id or uses, or any JSON string: withheld when a line it is on is not clean."""
        if any(n in self.withheld or n in self.redacted for n in lines):
            return {"withheld": "redacted"}
        if any(n in self.long for n in lines):
            return {"withheld": "too_long"}
        return self.text(s)

    @staticmethod
    def text(s):
        t = clean(s)
        return {"withheld": "too_long"} if len(t.encode("utf-8")) > MAX_KEPT else t


# --- 4.1 Line differences ---------------------------------------------------

def edit_script(a, b):
    n, m = len(a), len(b)
    L = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            L[i][j] = L[i + 1][j + 1] + 1 if a[i] == b[j] else max(L[i + 1][j], L[i][j + 1])
    ops, i, j = [], 0, 0
    while i < n and j < m:
        if a[i] == b[j]:
            ops.append(("m", i, j)); i += 1; j += 1
        elif L[i + 1][j] >= L[i][j + 1]:
            ops.append(("r", i, None)); i += 1
        else:
            ops.append(("a", None, j)); j += 1
    ops += [("r", k, None) for k in range(i, n)] + [("a", None, k) for k in range(j, m)]
    return ops


def hunks(ops):
    out, nb, nf, k = [], 0, 0, 0  # nb, nf: the next line of each side, from 0
    while k < len(ops):
        if ops[k][0] == "m":
            nb, nf = ops[k][1] + 1, ops[k][2] + 1
            k += 1
            continue
        removed, added = [], []
        while k < len(ops) and ops[k][0] != "m":
            if ops[k][0] == "r":
                removed.append(ops[k][1] + 1)
            else:
                added.append(ops[k][2] + 1)
            k += 1
        out.append({"baseline": {"start": removed[0] if removed else nb + 1, "count": len(removed)},
                    "failed": {"start": added[0] if added else nf + 1, "count": len(added)},
                    "removed": removed, "added": added})
        if removed:
            nb = removed[-1]
        if added:
            nf = added[-1]
    return out


# --- 4.2 Workflow structure ----------------------------------------------------

PLAIN_KEY = re.compile(r"([A-Za-z0-9_.-]+):(?:$|[ \t])")


def key_of(text):
    """(name, rest) for a key line's text after its indentation, or None."""
    m = PLAIN_KEY.match(text)
    if m:
        return m.group(1), text[len(m.group(1)) + 1:]
    if text[:1] in ('"', "'"):
        end = text.find(text[0], 1)
        if end < 0 or text[end + 1:end + 2] != ":":
            return None
        rest = text[end + 2:]
        if rest and rest[0] not in " \t":
            return None
        return text[1:end], rest
    return None


def empty_value(rest):
    t = rest.lstrip(" \t")
    return t == "" or t.startswith("#")


def inline_value(rest):
    t = rest.lstrip(" \t")
    if t == "" or t[0] in "#|>":
        return None
    if t[0] in "\"'":
        v = t[1:]
        end = v.rfind(t[0])
        if end >= 0:
            v = v[:end]
        return v or None
    m = re.search(r"[ \t]#", t)
    if m:
        t = t[:m.start()]
    return t.rstrip(" \t") or None


def doc_marker(text):
    if text[:3] not in ("---", "..."):
        return False
    r = text[3:]
    if r == "":
        return True
    if r[0] not in " \t":
        return False
    r = r.lstrip(" \t")
    return r == "" or r.startswith("#")


class Step:
    def __init__(self, job, n, start, job_line):
        self.job, self.n, self.start, self.end, self.job_line = job, n, start, start, job_line
        self.p, self.lines, self.values = None, [start], {}


def scan(lines):
    """(code, contexts, steps). contexts[i] is None for no context, or a dict
    with job/job_line, step (index into steps), key/key_line."""
    ctx = [None] * len(lines)
    steps = []
    st = dict(seen=False, jobs_seen=False, in_jobs=False, top=None, J=None, K=None, S=None,
              in_steps=False, job=None, job_line=0, job_key=None, step_key=None)
    last = None
    for i, raw in enumerate(lines):
        n = i + 1
        line = raw.decode("utf-8")
        rest = line.lstrip(" \t")
        if rest == "" or rest.startswith("#"):
            ctx[i] = last
            continue
        lead = line[:len(line) - len(rest)]
        if "\t" in lead:
            return "tab_indent", None, None
        indent, text = len(lead), rest
        if indent == 0 and doc_marker(text):
            if st["seen"]:
                return "multiple_documents", None, None
            continue
        if not st["seen"] and indent > 0:
            return "unrecognized_top_level", None, None
        st["seen"] = True
        c, code = read_line(st, steps, n, indent, text)
        if code:
            return code, None, None
        ctx[i] = last = c
    if not st["jobs_seen"]:
        return "no_jobs", None, None
    return "recognized", ctx, steps


def read_line(st, steps, n, indent, text):
    if indent == 0:
        k = key_of(text)
        if k is None:
            return None, "unrecognized_top_level"
        st["top"], st["in_jobs"], st["in_steps"] = (k[0], n), False, False
        if k[0] == "jobs":
            if not empty_value(k[1]):
                return None, "jobs_not_block"
            st["in_jobs"], st["jobs_seen"], st["J"] = True, True, None
        return {"key": (k[0], n)}, None
    if not st["in_jobs"]:
        return {"key": st["top"]}, None
    if st["J"] is None:
        st["J"] = indent
    if indent < st["J"]:
        return None, "unrecognized_indentation"
    if indent == st["J"]:
        k = key_of(text)
        if k is None:
            return None, "unrecognized_job"
        st.update(job=(k[0], n), K=None, in_steps=False, job_key=None, stepn=0)
        return {"job": st["job"]}, None
    if st["K"] is None:
        st["K"] = indent
    item = text == "-" or text.startswith("- ")
    if st["in_steps"]:
        if st["S"] is None:
            if not item or indent < st["K"]:
                return None, "unrecognized_steps"
            st["S"] = indent
        if indent == st["S"] and item:
            st["stepn"] += 1
            s = Step(st["job"][0], st["stepn"], n, st["job"][1])
            steps.append(s)
            st["step_key"] = None
            if text[1:].strip(" \t") != "":
                after = text[1:].lstrip(" ")
                s.p = indent + len(text) - len(after)
                k = key_of(after)
                if k:
                    st["step_key"] = (k[0], n)
                    set_value(s, k, n)
            return step_ctx(st, len(steps) - 1), None
        if indent > st["S"]:
            s = steps[-1]
            if s.p is None:
                s.p = indent
            if indent < s.p:
                return None, "unrecognized_step"
            if indent == s.p:
                k = key_of(text)
                if k is None:
                    return None, "unrecognized_step"
                st["step_key"] = (k[0], n)
                set_value(s, k, n)
            s.end = n
            s.lines.append(n)
            return step_ctx(st, len(steps) - 1), None
        if indent < st["K"] or (indent == st["K"] and not item):
            st["in_steps"] = False
        else:
            return None, "unrecognized_steps"
    if indent < st["K"]:
        return None, "unrecognized_indentation"
    if indent == st["K"]:
        k = key_of(text)
        if k is None:
            return None, "unrecognized_job_key"
        st["job_key"] = (k[0], n)
        if k[0] == "steps":
            if not empty_value(k[1]):
                return None, "steps_not_block"
            st["in_steps"], st["S"] = True, None
    c = {"job": st["job"]}
    if st["job_key"]:
        c["key"] = st["job_key"]
    return c, None


def set_value(s, k, n):
    if k[0] in ("name", "id", "uses"):
        v = inline_value(k[1])
        if v is not None:
            s.values[k[0]] = (v, n)


def step_ctx(st, index):
    c = {"job": st["job"], "step": index}
    if st["step_key"]:
        c["key"] = st["step_key"]
    return c


def compare_workflow(b, f, reason, keep):
    if reason:
        return {"status": "not_compared", "reason": reason}
    if len(b.lines) > MAX_WORKFLOW_LINES or len(f.lines) > MAX_WORKFLOW_LINES:
        return {"status": "not_compared", "reason": "too_many_lines"}
    hs = hunks(edit_script(b.lines, f.lines))
    scans = {"baseline": scan(b.lines), "failed": scan(f.lines)}
    src = {"baseline": b, "failed": f}
    changed = {"baseline": set(), "failed": set()}
    listed_hunks, lines = [], []
    for k, h in enumerate(hs):
        changed["baseline"].update(h["removed"])
        changed["failed"].update(h["added"])
        if k >= MAX_HUNKS:
            continue
        listed_hunks.append({"baseline": h["baseline"], "failed": h["failed"]})
        for side, nums in (("baseline", h["removed"]), ("failed", h["added"])):
            for n in nums:
                if len(lines) < MAX_LINES:
                    lines.append(line_entry(side, n, src[side], scans[side], keep[side]))
    steps = touched("failed", scans["failed"], changed["failed"], keep["failed"]) + touched("baseline", scans["baseline"], changed["baseline"], keep["baseline"])
    return {"status": "compared", "same_bytes": b.raw == f.raw, "structure": {"failed": scans["failed"][0], "baseline": scans["baseline"][0]},
            "changed_lines": {"failed": len(changed["failed"]), "baseline": len(changed["baseline"])},
            "hunks_total": len(hs), "hunks": listed_hunks, "lines": lines,
            "steps_touched": len(steps), "steps": steps[:MAX_STEPS]}


def line_entry(side, n, src, sc, keep):
    raw = src.lines[n - 1]
    e = {"side": side, "line": n, "text": keep.line(n, raw)}
    if keep.clean(n):
        e["line_sha256"] = sha256(raw)
    code, ctx, steps = sc
    if code == "recognized" and ctx[n - 1]:
        c = ctx[n - 1]
        if "job" in c:
            e["job"] = keep.name(c["job"][0], c["job"][1])
        if "step" in c:
            e["step"] = steps[c["step"]].n
        if "key" in c:
            e["key"] = keep.name(c["key"][0], c["key"][1])
    return e


def touched(side, sc, changed, keep):
    code, ctx, steps = sc
    if code != "recognized":
        return []
    out = []
    for index, s in enumerate(steps):
        mine = sorted(n for n in changed if ctx[n - 1] and ctx[n - 1].get("step") == index)
        if not mine:
            continue
        keys = {}
        for n in mine:
            if "key" in ctx[n - 1]:
                name, at = ctx[n - 1]["key"]
                if name not in keys or at < keys[name]:
                    keys[name] = at
        e = {"side": side, "job": keep.name(s.job, s.job_line), "step": s.n, "start": s.start, "end": s.end,
             "change": ({"failed": "added", "baseline": "removed"}[side] if all(n in changed for n in s.lines) else "changed"),
             "keys": [keep.name(k, keys[k]) for k in sorted(keys, key=lambda k: k.encode("utf-8"))]}
        for name in ("name", "id", "uses"):
            if name in s.values:
                e[name] = keep.value(*s.values[name])
        out.append(e)
    return out


# --- JSON with the line of each name ----------------------------------------

class JSONError(Exception):
    pass


NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")


class Reader:
    def __init__(self, text):
        self.s, self.i = text, 0

    def line_at(self, i):
        return self.s.count("\n", 0, i) + 1

    def ws(self):
        while self.i < len(self.s) and self.s[self.i] in " \t\r\n":
            self.i += 1

    def value(self, depth):
        self.ws()
        if self.i >= len(self.s):
            raise JSONError("end")
        c = self.s[self.i]
        if c in "{[" and depth >= 64:
            raise JSONError("too deep")
        if c == "{":
            self.i += 1
            members = []
            self.ws()
            if self.s[self.i:self.i + 1] == "}":
                self.i += 1
                return ("o", members)
            while True:
                self.ws()
                if self.s[self.i:self.i + 1] != '"':
                    raise JSONError("name")
                line = self.line_at(self.i)
                key = self.string()
                self.ws()
                if self.s[self.i:self.i + 1] != ":":
                    raise JSONError("colon")
                self.i += 1
                v = self.value(depth + 1)
                members.append((key, line, v, self.line_at(self.i - 1)))  # the value ends on that line
                self.ws()
                c = self.s[self.i:self.i + 1]
                self.i += 1
                if c == "}":
                    return ("o", members)
                if c != ",":
                    raise JSONError("object")
        if c == "[":
            self.i += 1
            self.ws()
            if self.s[self.i:self.i + 1] == "]":
                self.i += 1
                return ("a", None)
            while True:
                self.value(depth + 1)
                self.ws()
                c = self.s[self.i:self.i + 1]
                self.i += 1
                if c == "]":
                    return ("a", None)
                if c != ",":
                    raise JSONError("array")
        if c == '"':
            return ("s", self.string())
        for lit, v in (("true", ("b", True)), ("false", ("b", False)), ("null", ("z", None))):
            if self.s.startswith(lit, self.i):
                self.i += len(lit)
                return v
        m = NUMBER.match(self.s, self.i)
        if m and m.end() > self.i:
            self.i = m.end()
            return ("n", m.group(0))
        raise JSONError("value")

    def string(self):
        j = self.i + 1
        while j < len(self.s):
            ch = self.s[j]
            if ch == "\\":
                j += 2
                continue
            if ch == '"':
                break
            if ord(ch) < 0x20:
                raise JSONError("control character")
            j += 1
        else:
            raise JSONError("unterminated")
        raw = self.s[self.i:j + 1]
        self.i = j + 1
        try:
            return json.loads(raw)
        except ValueError:
            raise JSONError("escape")


def read_json(src):
    r = Reader(src.data.decode("utf-8"))
    v = r.value(0)
    r.ws()
    if r.i != len(r.s):
        raise JSONError("trailing")
    return v


def last_members(node, notes):
    out = {}
    for key, line, val, vline in node[1]:
        if key in out:
            notes["duplicate_key"] = notes.get("duplicate_key", 0) + 1
        out[key] = (line, val, vline)
    return out


def json_pair(b, f):
    try:
        nb, nf = read_json(b), read_json(f)
    except JSONError:
        return None, None, "invalid_json"
    if nb[0] != "o" or nf[0] != "o":
        return None, None, "not_an_object"
    return nb, nf, None


def read_manifest(node):
    notes, out = {}, {}
    top = last_members(node, notes)
    for sec in SECTIONS:
        out[sec] = {}
        if sec not in top:
            continue
        line, val, _ = top[sec]
        if val[0] != "o":
            notes["section_not_object"] = notes.get("section_not_object", 0) + 1
            continue
        for name, (nline, v, vline) in last_members(val, notes).items():
            if v[0] != "s":
                notes["value_not_string"] = notes.get("value_not_string", 0) + 1
                continue
            out[sec][name] = (v[1], nline, vline)
    return out, notes


def compare_manifest(b, f, reason, keep):
    if reason:
        return {"status": "not_compared", "reason": reason}
    nb, nf, reason = json_pair(b, f)
    if reason:
        return {"status": "not_compared", "reason": reason}
    (mb, notes_b), (mf, notes_f) = read_manifest(nb), read_manifest(nf)
    totals, changes = {"added": 0, "removed": 0, "changed": 0}, []
    for sec in SECTIONS:
        for name in sorted(set(mb[sec]) | set(mf[sec]), key=lambda k: k.encode("utf-8")):
            eb, ef = mb[sec].get(name), mf[sec].get(name)
            if eb and ef and eb[0] == ef[0]:
                continue
            change = "changed" if eb and ef else ("added" if ef else "removed")
            totals[change] += 1
            c = {"section": sec, "name": keep["failed" if ef else "baseline"].value(name, (ef or eb)[1]), "change": change}
            for side, e, src in (("baseline", eb, b), ("failed", ef, f)):
                if e:
                    m = {"value": keep[side].value(e[0], e[1], e[2]), "line": e[1]}
                    if keep[side].clean(e[1]):
                        m["line_sha256"] = sha256(src.lines[e[1] - 1])
                    c[side] = m
            if len(changes) < MAX_MANIFEST:
                changes.append(c)
    return {"status": "compared", "same_bytes": b.raw == f.raw, "notes": {"failed": notes_f, "baseline": notes_b}, "totals": totals, "changes": changes}


def read_lockfile(node):
    notes = {}
    top = last_members(node, notes)
    v, p = top.get("lockfileVersion"), top.get("packages")
    if not v or v[1][0] != "n" or v[1][1] not in ("2", "3") or not p or p[1][0] != "o":
        return None
    out = {}
    for path, (line, val, _) in last_members(p[1], notes).items():
        if val[0] != "o":
            notes["package_not_object"] = notes.get("package_not_object", 0) + 1
            continue
        fields = last_members(val, notes)
        e = {"line": line, "strs": {}, "link": None}
        for name in PKG_STRINGS:
            if name in fields:
                fl, fv, fvl = fields[name]
                if fv[0] != "s":
                    notes["field_invalid"] = notes.get("field_invalid", 0) + 1
                else:
                    e["strs"][name] = (fv[1], fl, fvl)
        if "link" in fields:
            fl, fv, _ = fields["link"]
            if fv[0] != "b":
                notes["field_invalid"] = notes.get("field_invalid", 0) + 1
            else:
                e["link"] = fv[1]
        out[path] = e
    return int(v[1][1]), out, notes


def compare_lockfile(b, f, reason, keep):
    if reason:
        return {"status": "not_compared", "reason": reason}
    nb, nf, reason = json_pair(b, f)
    if reason:
        return {"status": "not_compared", "reason": reason}
    rb, rf = read_lockfile(nb), read_lockfile(nf)
    if rb is None or rf is None:
        return {"status": "not_compared", "reason": "unsupported_lockfile_version"}
    (vb, pb, notes_b), (vf, pf, notes_f) = rb, rf
    empty = {"line": 0, "strs": {}, "link": None}
    totals, changes = {"added": 0, "removed": 0, "changed": 0}, []

    def side(src, k, e):
        s = {}
        for name in PKG_STRINGS:
            if name in e["strs"]:
                s[name] = k.value(*e["strs"][name])
        if e["link"] is not None:
            s["link"] = e["link"]
        s["line"] = e["line"]
        if k.clean(e["line"]):
            s["line_sha256"] = sha256(src.lines[e["line"] - 1])
        return s

    for path in sorted(set(pb) | set(pf), key=lambda k: k.encode("utf-8")):
        eb, ef = pb.get(path), pf.get(path)
        x, y = eb or empty, ef or empty
        fields = [n for n in PKG_STRINGS if x["strs"].get(n, (None,))[0] != y["strs"].get(n, (None,))[0] or ((n in x["strs"]) != (n in y["strs"]))]
        if x["link"] != y["link"]:
            fields.append("link")
        if eb and ef and not fields:
            continue
        change = "changed" if eb and ef else ("added" if ef else "removed")
        totals[change] += 1
        c = {"path": keep["failed" if ef else "baseline"].value(path, (ef or eb)["line"]), "change": change, "fields": fields}
        if eb:
            c["baseline"] = side(b, keep["baseline"], eb)
        if ef:
            c["failed"] = side(f, keep["failed"], ef)
        if len(changes) < MAX_LOCKFILE:
            changes.append(c)
    return {"status": "compared", "same_bytes": b.raw == f.raw, "lockfile_version": {"failed": vf, "baseline": vb},
            "notes": {"failed": notes_f, "baseline": notes_b}, "totals": totals, "changes": changes}


# --- Cases ------------------------------------------------------------------

def expected_for(manifest, case):
    declared = case.get("kept", {}).get("lines", {})
    files, srcs = [], {}
    missing = case.get("missing") or {}
    for role in ROLES:
        present = {s: os.path.exists(os.path.join(HERE, "sources", case["id"], s, NAMES[role])) for s in SIDES}
        requested = any(present.values()) or missing.get("role") == role
        for s in SIDES:
            d = {"role": role, "side": s}
            if not requested:
                d["status"] = "not_requested"
            elif present[s]:
                raw = open(os.path.join(HERE, "sources", case["id"], s, NAMES[role]), "rb").read()
                src = Source(raw)
                srcs[(role, s)] = src
                d.update(path=manifest["paths"][role], status="fetched", mode="100644", blob_sha=git_blob(raw),
                         bytes=len(raw), sha256=sha256(raw), text="utf8" if src.utf8 else "not_utf8", line_count=len(src.lines))
                if src.bom:
                    d["bom"] = True
            else:
                d.update(path=manifest["paths"][role], status="missing", at=1)
            files.append(d)
    keep = {role: {s: Keeper(declared.get(role, {}).get(s, {}).get("redacted", []), declared.get(role, {}).get(s, {}).get("withheld", []),
                          srcs.get((role, s))) for s in SIDES} for role in ROLES}
    out = {"files": files}
    for role, fn in (("workflow", compare_workflow), ("manifest", compare_manifest), ("lockfile", compare_lockfile)):
        fd, bd = files[2 * ROLES.index(role)], files[2 * ROLES.index(role) + 1]
        if fd["status"] == "not_requested":
            reason = "not_requested"
        elif fd["status"] != "fetched" or bd["status"] != "fetched":
            reason = "file_unavailable"
        elif fd["text"] != "utf8" or bd["text"] != "utf8":
            reason = "not_utf8"
        else:
            reason = None
        out[role] = fn(srcs.get((role, "baseline")), srcs.get((role, "failed")), reason, keep[role])
    return out


def same(want, got, path, secrets, problems):
    if want is REDACTED:
        if not isinstance(got, str) or "[REDACTED:" not in got or any(s in got for s in secrets):
            problems.append(f"{path}: want redacted text, got {got!r}")
        return
    if isinstance(want, dict) and isinstance(got, dict):
        for k in sorted(set(want) | set(got)):
            if k not in got or k not in want:
                problems.append(f"{path}/{k}: present on one side only")
            else:
                same(want[k], got[k], f"{path}/{k}", secrets, problems)
        return
    if isinstance(want, list) and isinstance(got, list):
        if len(want) != len(got):
            problems.append(f"{path}: {len(got)} entries; want {len(want)}")
            return
        for i, (w, g) in enumerate(zip(want, got)):
            same(w, g, f"{path}/{i}", secrets, problems)
        return
    if want != got or type(want) is not type(got):
        problems.append(f"{path}: {got!r}; want {want!r}")


def main():
    manifest = json.load(open(os.path.join(HERE, "manifest.json"), encoding="utf-8"))
    if manifest.get("contract") != "aftergreen.source-context.v0":
        sys.exit("manifest: wrong contract")
    failed_cases = 0
    for case in manifest["cases"]:
        stored_raw = open(os.path.join(HERE, case["expect"]), "rb").read()
        stored = json.loads(stored_raw)
        problems = []
        secrets = case.get("kept", {}).get("secrets", [])
        for s in secrets:
            if s.encode("utf-8") in stored_raw:
                problems.append(f"the expected file holds the secret {s!r}")
        same(expected_for(manifest, case), stored, "", secrets, problems)
        status = "ok" if not problems else "MISMATCH"
        print(f"{case['id']}: {status}")
        for p in problems[:20]:
            print("   ", p)
        failed_cases += bool(problems)
    print(f"{len(manifest['cases']) - failed_cases} of {len(manifest['cases'])} cases agree")
    sys.exit(1 if failed_cases else 0)


if __name__ == "__main__":
    main()
