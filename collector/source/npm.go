package source

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"sort"
)

// JSON with line numbers (sections 4.3 and 4.4). Every object keeps all its
// members, repeats included, each with the line of its name.

type jnode struct {
	kind    byte // 'o'bject, 'a'rray, 's'tring, 'n'umber, 'b'oolean, 'z' null
	str     string
	b       bool
	members []jmember
}

type jmember struct {
	key     string
	line    int // the line of the name
	valLine int // the line where the value ends
	val     *jnode
}

const maxJSONDepth = 64

var errJSONDepth = errors.New("nested too deep")

func parseJSONLines(data []byte) (*jnode, error) {
	var newlines []int
	for i, c := range data {
		if c == '\n' {
			newlines = append(newlines, i)
		}
	}
	// A name cannot hold a line break, so the line of the byte just before
	// the end of its token is its line.
	lineAt := func(end int64) int { return 1 + sort.SearchInts(newlines, int(end)) }
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var parse func(depth int) (*jnode, error)
	parse = func(depth int) (*jnode, error) {
		tok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		switch v := tok.(type) {
		case json.Delim:
			if depth >= maxJSONDepth {
				return nil, errJSONDepth
			}
			if v == '[' {
				for dec.More() {
					if _, err := parse(depth + 1); err != nil {
						return nil, err
					}
				}
				_, err := dec.Token()
				return &jnode{kind: 'a'}, err
			}
			n := &jnode{kind: 'o'}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				k, ok := kt.(string)
				if !ok {
					return nil, errors.New("a name is not a string")
				}
				line := lineAt(dec.InputOffset() - 1)
				val, err := parse(depth + 1)
				if err != nil {
					return nil, err
				}
				n.members = append(n.members, jmember{k, line, lineAt(dec.InputOffset() - 1), val})
			}
			_, err := dec.Token()
			return n, err
		case string:
			return &jnode{kind: 's', str: v}, nil
		case json.Number:
			return &jnode{kind: 'n', str: v.String()}, nil
		case bool:
			return &jnode{kind: 'b', b: v}, nil
		case nil:
			return &jnode{kind: 'z'}, nil
		}
		return nil, errors.New("unexpected token")
	}
	root, err := parse(0)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("more than one JSON value")
	}
	return root, nil
}

// lastMembers maps each name of object n to its last member, counting each
// repeat as duplicate_key.
func lastMembers(n *jnode, notes map[string]int) map[string]jmember {
	out := map[string]jmember{}
	for _, m := range n.members {
		if _, ok := out[m.key]; ok {
			notes["duplicate_key"]++
		}
		out[m.key] = m
	}
	return out
}

func sortedKeys[V any](maps ...map[string]V) []string {
	seen := map[string]bool{}
	var keys []string
	for _, m := range maps {
		for k := range m {
			if !seen[k] {
				seen[k] = true
				keys = append(keys, k)
			}
		}
	}
	sort.Strings(keys)
	return keys
}

// readJSONPair parses both sides, baseline first, and returns the reason
// they are not compared, if any.
func readJSONPair(b, f *fileText) (*jnode, *jnode, string) {
	rb, err := parseJSONLines(b.data)
	if err != nil {
		return nil, nil, "invalid_json"
	}
	rf, err := parseJSONLines(f.data)
	if err != nil {
		return nil, nil, "invalid_json"
	}
	if rb.kind != 'o' || rf.kind != 'o' {
		return nil, nil, "not_an_object"
	}
	return rb, rf, ""
}

var manifestSections = []string{"dependencies", "devDependencies", "optionalDependencies", "peerDependencies"}

type depEntry struct {
	value   string
	line    int // the name's line
	valLine int // the value's line
}

func readManifest(root *jnode) (map[string]map[string]depEntry, map[string]int) {
	notes := map[string]int{}
	top := lastMembers(root, notes)
	out := map[string]map[string]depEntry{}
	for _, sec := range manifestSections {
		out[sec] = map[string]depEntry{}
		m, ok := top[sec]
		if !ok {
			continue
		}
		if m.val.kind != 'o' {
			notes["section_not_object"]++
			continue
		}
		for name, e := range lastMembers(m.val, notes) {
			if e.val.kind != 's' {
				notes["value_not_string"]++
				continue
			}
			out[sec][name] = depEntry{e.val.str, e.line, e.valLine}
		}
	}
	return out, notes
}

func compareManifest(b, f *fileText, reason string) any {
	if reason != "" {
		return &NotCompared{"not_compared", reason}
	}
	rb, rf, reason := readJSONPair(b, f)
	if reason != "" {
		return &NotCompared{"not_compared", reason}
	}
	mb, nb := readManifest(rb)
	mf, nf := readManifest(rf)
	doc := &ManifestDoc{Status: "compared", SameBytes: bytes.Equal(b.raw, f.raw), Notes: Sides[map[string]int]{nf, nb}, Changes: []DepChange{}}
	side := func(t *fileText, e depEntry) *DepSide {
		return &DepSide{Value: t.keptValue(e.value, e.line, e.valLine), Line: e.line, LineSHA256: t.citedSHA(e.line)}
	}
	for _, sec := range manifestSections {
		for _, name := range sortedKeys(mb[sec], mf[sec]) {
			eb, inB := mb[sec][name]
			ef, inF := mf[sec][name]
			c := DepChange{Section: sec}
			switch {
			case inB && inF && eb.value == ef.value:
				continue
			case inB && inF:
				c.Change, doc.Totals.Changed = "changed", doc.Totals.Changed+1
			case inF:
				c.Change, doc.Totals.Added = "added", doc.Totals.Added+1
			default:
				c.Change, doc.Totals.Removed = "removed", doc.Totals.Removed+1
			}
			if inF {
				c.Name, c.Failed = f.keptValue(name, ef.line), side(f, ef)
			} else {
				c.Name = b.keptValue(name, eb.line)
			}
			if inB {
				c.Baseline = side(b, eb)
			}
			if len(doc.Changes) < maxManifestChanges {
				doc.Changes = append(doc.Changes, c)
			}
		}
	}
	return doc
}

// pkgEntry holds one package's compared fields and their lines.
type pkgEntry struct {
	line     int
	strs     map[string]depEntry // version, resolved, integrity
	link     *bool
	linkLine int
}

var pkgStringFields = []string{"version", "resolved", "integrity"}

func readLockfile(root *jnode) (int, map[string]pkgEntry, map[string]int, bool) {
	notes := map[string]int{}
	top := lastMembers(root, notes)
	v, okV := top["lockfileVersion"]
	p, okP := top["packages"]
	if !okV || v.val.kind != 'n' || (v.val.str != "2" && v.val.str != "3") || !okP || p.val.kind != 'o' {
		return 0, nil, nil, false
	}
	version := int(v.val.str[0] - '0')
	out := map[string]pkgEntry{}
	for path, m := range lastMembers(p.val, notes) {
		if m.val.kind != 'o' {
			notes["package_not_object"]++
			continue
		}
		e := pkgEntry{line: m.line, strs: map[string]depEntry{}}
		fields := lastMembers(m.val, notes)
		for _, name := range pkgStringFields {
			if fm, ok := fields[name]; ok {
				if fm.val.kind != 's' {
					notes["field_invalid"]++
					continue
				}
				e.strs[name] = depEntry{fm.val.str, fm.line, fm.valLine}
			}
		}
		if fm, ok := fields["link"]; ok {
			if fm.val.kind != 'b' {
				notes["field_invalid"]++
			} else {
				b := fm.val.b
				e.link, e.linkLine = &b, fm.line
			}
		}
		out[path] = e
	}
	return version, out, notes, true
}

func compareLockfile(b, f *fileText, reason string) any {
	if reason != "" {
		return &NotCompared{"not_compared", reason}
	}
	rb, rf, reason := readJSONPair(b, f)
	if reason != "" {
		return &NotCompared{"not_compared", reason}
	}
	vb, pb, nb, okB := readLockfile(rb)
	vf, pf, nf, okF := readLockfile(rf)
	if !okB || !okF {
		return &NotCompared{"not_compared", "unsupported_lockfile_version"}
	}
	doc := &LockfileDoc{Status: "compared", SameBytes: bytes.Equal(b.raw, f.raw), LockfileVersion: Sides[int]{vf, vb}, Notes: Sides[map[string]int]{nf, nb}, Changes: []PkgChange{}}
	side := func(t *fileText, e pkgEntry) *PkgSide {
		s := &PkgSide{Line: e.line, LineSHA256: t.citedSHA(e.line), Link: e.link}
		for _, name := range pkgStringFields {
			if d, ok := e.strs[name]; ok {
				k := t.keptValue(d.value, d.line, d.valLine)
				switch name {
				case "version":
					s.Version = &k
				case "resolved":
					s.Resolved = &k
				case "integrity":
					s.Integrity = &k
				}
			}
		}
		return s
	}
	for _, path := range sortedKeys(pb, pf) {
		eb, inB := pb[path]
		ef, inF := pf[path]
		var fields []string
		for _, name := range pkgStringFields {
			db, hb := eb.strs[name]
			df, hf := ef.strs[name]
			if hb != hf || db.value != df.value {
				fields = append(fields, name)
			}
		}
		if (eb.link == nil) != (ef.link == nil) || (eb.link != nil && *eb.link != *ef.link) {
			fields = append(fields, "link")
		}
		c := PkgChange{Fields: fields}
		switch {
		case inB && inF && len(fields) == 0:
			continue
		case inB && inF:
			c.Change, doc.Totals.Changed = "changed", doc.Totals.Changed+1
		case inF:
			c.Change, doc.Totals.Added = "added", doc.Totals.Added+1
		default:
			c.Change, doc.Totals.Removed = "removed", doc.Totals.Removed+1
		}
		if c.Fields == nil {
			c.Fields = []string{}
		}
		if inF {
			c.Path, c.Failed = f.keptValue(path, ef.line), side(f, ef)
		} else {
			c.Path = b.keptValue(path, eb.line)
		}
		if inB {
			c.Baseline = side(b, eb)
		}
		if len(doc.Changes) < maxLockfileChanges {
			doc.Changes = append(doc.Changes, c)
		}
	}
	return doc
}
