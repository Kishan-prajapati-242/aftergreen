package retrieve

import (
	"encoding/json"
	"errors"
	"sort"

	"aftergreen/collector/source"
)

// Passages (section 2). The inputs have been validated and bound before
// they are decoded here.

type passage struct {
	input, side, source string
	kind                int
	path                string
	start, end          int
	lines               []Line
	entry               *Entry
	cov                 Coverage
	text                []string // the strings tokenized
	logLines            bool     // text holds log lines, which lose a leading timestamp
	tokens              []string
}

type logSource struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Status    string `json:"status"`
	Extent    string `json:"extent"`
	LineCount int    `json:"line_count"`
	Lines     []struct {
		N    int    `json:"n"`
		Text string `json:"text"`
	} `json:"lines"`
	Omitted []struct {
		Start  int    `json:"start"`
		End    int    `json:"end"`
		Reason string `json:"reason"`
	} `json:"omitted"`
}

// jobLog returns a document's one job-log source.
func jobLog(raw []byte) (*logSource, error) {
	var doc struct {
		Sources []logSource `json:"sources"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	for i := range doc.Sources {
		if doc.Sources[i].Kind == "job_log" {
			return &doc.Sources[i], nil
		}
	}
	return nil, errors.New("no job log") // unreachable: the input contracts require one
}

func yes() *bool { b := true; return &b }
func no() *bool  { b := false; return &b }

// logPassages cuts a present log's included lines into passages.
func logPassages(s *logSource, input, side string) []passage {
	if s.Status != "present" {
		return nil
	}
	text := map[int]string{}
	var ns []int
	for _, l := range s.Lines {
		text[l.N] = l.Text
		ns = append(ns, l.N)
	}
	sort.Ints(ns)
	omittedAt := func(n int) *Edge {
		for _, o := range s.Omitted {
			if n >= o.Start && n <= o.End {
				return &Edge{State: "omitted", Reason: o.Reason, Lines: o.End - o.Start + 1}
			}
		}
		return &Edge{State: "omitted"} // unreachable: every line is included or omitted
	}
	included := map[int]bool{}
	for _, n := range ns {
		included[n] = true
	}
	before := func(start int) *Edge {
		switch {
		case start == 1:
			return &Edge{State: "start_of_log"}
		case included[start-1]:
			return &Edge{State: "continues"}
		}
		return omittedAt(start - 1)
	}
	after := func(end int) *Edge {
		switch {
		case end == s.LineCount && s.Extent == "complete":
			return &Edge{State: "end_of_log"}
		case end == s.LineCount:
			return &Edge{State: "not_received"}
		case included[end+1]:
			return &Edge{State: "continues"}
		}
		return omittedAt(end + 1)
	}
	var out []passage
	for _, seg := range segments(ns) {
		for c := seg[0]; c <= seg[1]; c += PassageLines {
			e := min(c+PassageLines-1, seg[1])
			p := passage{input: input, side: side, source: s.ID, kind: kindLog, start: c, end: e, logLines: true}
			redacted := false
			for n := c; n <= e; n++ {
				p.lines = append(p.lines, Line{N: n, Text: text[n]})
				p.text = append(p.text, text[n])
				redacted = redacted || markerRE.MatchString(text[n])
			}
			cut := s.Extent != "complete" && e == s.LineCount
			p.cov = Coverage{Extent: s.Extent, Before: before(c), After: after(e), RedactedInline: &redacted, LastLineMayBeCut: &cut}
			out = append(out, p)
		}
	}
	return out
}

// segments returns the runs of consecutive numbers in sorted ns, as
// [first, last] pairs.
func segments(ns []int) [][2]int {
	var out [][2]int
	for i, n := range ns {
		if i > 0 && n == ns[i-1]+1 {
			out[len(out)-1][1] = n
			continue
		}
		out = append(out, [2]int{n, n})
	}
	return out
}

type supplementDoc struct {
	Schema  string `json:"schema"`
	Outcome string `json:"outcome"`
	Files   []struct {
		Role      string `json:"role"`
		Side      string `json:"side"`
		Path      string `json:"path"`
		Status    string `json:"status"`
		LineCount int    `json:"line_count"`
	} `json:"files"`
	Workflow json.RawMessage   `json:"workflow"`
	Manifest json.RawMessage   `json:"manifest"`
	Lockfile json.RawMessage   `json:"lockfile"`
	Requests []json.RawMessage `json:"requests"`
}

type workflowLines struct {
	Status       string `json:"status"`
	Reason       string `json:"reason"`
	ChangedLines struct {
		Failed   int `json:"failed"`
		Baseline int `json:"baseline"`
	} `json:"changed_lines"`
	Lines []struct {
		Side string       `json:"side"`
		Line int          `json:"line"`
		Text source.Kept  `json:"text"`
		Job  *source.Kept `json:"job"`
		Step int          `json:"step"`
		Key  *source.Kept `json:"key"`
	} `json:"lines"`
}

type depSide struct {
	Value source.Kept `json:"value"`
	Line  int         `json:"line"`
}

type manifestChanges struct {
	Status  string `json:"status"`
	Reason  string `json:"reason"`
	Changes []struct {
		Section  string      `json:"section"`
		Name     source.Kept `json:"name"`
		Change   string      `json:"change"`
		Baseline *depSide    `json:"baseline"`
		Failed   *depSide    `json:"failed"`
	} `json:"changes"`
}

type pkgSide struct {
	Version   *source.Kept `json:"version"`
	Resolved  *source.Kept `json:"resolved"`
	Integrity *source.Kept `json:"integrity"`
	Link      *bool        `json:"link"`
	Line      int          `json:"line"`
}

type lockfileChanges struct {
	Status  string `json:"status"`
	Reason  string `json:"reason"`
	Changes []struct {
		Path     source.Kept `json:"path"`
		Change   string      `json:"change"`
		Fields   []string    `json:"fields"`
		Baseline *pkgSide    `json:"baseline"`
		Failed   *pkgSide    `json:"failed"`
	} `json:"changes"`
}

func (d *supplementDoc) path(role, side string) string {
	for _, f := range d.Files {
		if f.Role == role && f.Side == side {
			return f.Path
		}
	}
	return ""
}

// file returns the status and line count of one side's file.
func (d *supplementDoc) file(role, side string) (string, int) {
	for _, f := range d.Files {
		if f.Role == role && f.Side == side {
			return f.Status, f.LineCount
		}
	}
	return "", 0
}

// status returns one comparison's status and reason.
func (d *supplementDoc) status(role string) (string, string) {
	raw := map[string]json.RawMessage{"workflow": d.Workflow, "manifest": d.Manifest, "lockfile": d.Lockfile}[role]
	var s struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	json.Unmarshal(raw, &s) // the supplement was checked
	return s.Status, s.Reason
}

// keptText is a kept string's text, or "" when it is withheld or absent.
func keptText(k *source.Kept) string {
	if k == nil || k.Withheld != "" {
		return ""
	}
	return k.Text
}

// sourcePassages returns the supplement's passages: the workflow's kept,
// changed lines, failed side first, then the manifest and lockfile entries.
func sourcePassages(d *supplementDoc) ([]passage, error) {
	var out []passage
	var wf workflowLines
	if err := json.Unmarshal(d.Workflow, &wf); err != nil {
		return nil, err
	}
	if wf.Status == "compared" {
		complete := len(wf.Lines) == wf.ChangedLines.Failed+wf.ChangedLines.Baseline
		for _, side := range []string{"failed", "baseline"} {
			lines := map[int]Line{}
			kept, withheld := map[int]bool{}, map[int]bool{}
			var ns []int
			for _, l := range wf.Lines {
				if l.Side != side {
					continue
				}
				if l.Text.Withheld != "" {
					withheld[l.Line] = true
					continue
				}
				lines[l.Line] = Line{N: l.Line, Text: l.Text.Text, Job: l.Job, Step: l.Step, Key: l.Key}
				kept[l.Line] = true
				ns = append(ns, l.Line)
			}
			sort.Ints(ns)
			_, count := d.file("workflow", side)
			edge := func(n int) *Edge {
				switch {
				case n < 1:
					return &Edge{State: "start_of_file"}
				case n > count:
					return &Edge{State: "end_of_file"}
				case withheld[n]:
					return &Edge{State: "withheld"}
				case kept[n]:
					return &Edge{State: "continues"}
				}
				return &Edge{State: "not_listed"}
			}
			for _, seg := range segments(ns) {
				for c := seg[0]; c <= seg[1]; c += PassageLines {
					e := min(c+PassageLines-1, seg[1])
					p := passage{input: "source_context", side: side, source: "workflow", kind: kindWorkflow, path: d.path("workflow", side), start: c, end: e}
					redacted := false
					for n := c; n <= e; n++ {
						p.lines = append(p.lines, lines[n])
						p.text = append(p.text, lines[n].Text)
						redacted = redacted || markerRE.MatchString(lines[n].Text)
					}
					c2 := complete
					p.cov = Coverage{Basis: "run_head_sha", Before: edge(c - 1), After: edge(e + 1), RedactedInline: &redacted, LinesComplete: &c2}
					out = append(out, p)
				}
			}
		}
	}
	entryCov := func() Coverage { return Coverage{Basis: "run_head_sha", EntryFieldsOnly: yes()} }
	var md manifestChanges
	if err := json.Unmarshal(d.Manifest, &md); err != nil {
		return nil, err
	}
	if md.Status == "compared" {
		for _, c := range md.Changes {
			for _, side := range []string{"failed", "baseline"} {
				s := c.Failed
				if side == "baseline" {
					s = c.Baseline
				}
				if s == nil {
					continue
				}
				name, value := c.Name, s.Value
				p := passage{input: "source_context", side: side, source: "manifest", kind: kindManifest, path: d.path("manifest", side),
					start: s.Line, end: s.Line, entry: &Entry{Section: c.Section, Name: &name, Change: c.Change, Value: &value}, cov: entryCov(),
					text: []string{c.Section, keptText(&name), keptText(&value)}}
				out = append(out, p)
			}
		}
	}
	var ld lockfileChanges
	if err := json.Unmarshal(d.Lockfile, &ld); err != nil {
		return nil, err
	}
	if ld.Status == "compared" {
		for _, c := range ld.Changes {
			for _, side := range []string{"failed", "baseline"} {
				s := c.Failed
				if side == "baseline" {
					s = c.Baseline
				}
				if s == nil {
					continue
				}
				path := c.Path
				fields := append([]string{}, c.Fields...)
				p := passage{input: "source_context", side: side, source: "lockfile", kind: kindLockfile, path: d.path("lockfile", side),
					start: s.Line, end: s.Line, cov: entryCov(),
					entry: &Entry{Path: &path, Change: c.Change, Fields: fields, Version: s.Version, Resolved: s.Resolved, Integrity: s.Integrity, Link: s.Link},
					text:  []string{keptText(&path), keptText(s.Version), keptText(s.Resolved), keptText(s.Integrity)}}
				out = append(out, p)
			}
		}
	}
	return out, nil
}
