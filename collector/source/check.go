package source

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/pair"
)

// Problem is one problem a check found (section 7). Member, when given, is a
// member name of section 6, never a value.
type Problem struct {
	Code   string `json:"code"`
	Member string `json:"member,omitempty"`
}

type artifactRead struct {
	Schema     string          `json:"schema"`
	Basis      string          `json:"basis"`
	Statements []string        `json:"statements"`
	Outcome    string          `json:"outcome"`
	Stop       *StopDoc        `json:"stop"`
	FetchedAt  string          `json:"fetched_at"`
	Failed     SideDoc         `json:"failed"`
	Baseline   SideDoc         `json:"baseline"`
	Repository RepoDoc         `json:"repository"`
	Files      []FileDoc       `json:"files"`
	Workflow   json.RawMessage `json:"workflow"`
	Manifest   json.RawMessage `json:"manifest"`
	Lockfile   json.RawMessage `json:"lockfile"`
	Requests   []RequestDoc    `json:"requests"`
}

func strictDecode(raw []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("more than one JSON value")
	}
	return nil
}

var notComparedReasons = map[string]bool{
	"not_requested": true, "file_unavailable": true, "not_utf8": true, "too_many_lines": true,
	"invalid_json": true, "not_an_object": true, "unsupported_lockfile_version": true,
}

// decodeComparison reads a comparison as a NotCompared or as its compared
// form T.
func decodeComparison[T any](raw json.RawMessage) (any, *T, bool) {
	var probe struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(raw, &probe) != nil {
		return nil, nil, false
	}
	switch probe.Status {
	case "not_compared":
		var n NotCompared
		if strictDecode(raw, &n) != nil || !notComparedReasons[n.Reason] {
			return nil, nil, false
		}
		return &n, nil, true
	case "compared":
		var d T
		if strictDecode(raw, &d) != nil {
			return nil, nil, false
		}
		return &d, &d, true
	}
	return nil, nil, false
}

var fileStatuses = map[string]bool{
	"fetched": true, "missing": true, "not_regular": true, "too_large": true, "unsupported_encoding": true,
	"tree_truncated": true, "not_fetched": true, "not_requested": true, "revision_unavailable": true,
}

// notComparedFor are the reasons a role may give when both its files are
// fetched as UTF-8 text.
var notComparedFor = map[string]map[string]bool{
	"workflow": {"too_many_lines": true},
	"manifest": {"invalid_json": true, "not_an_object": true},
	"lockfile": {"invalid_json": true, "not_an_object": true, "unsupported_lockfile_version": true},
}

// Check checks a supplement offline against the two inputs (section 7). It
// reports the first problem that applies, or nil.
func Check(raw, failedRaw, baselineRaw []byte) []Problem {
	one := func(code, member string) []Problem { return []Problem{{Code: code, Member: member}} }
	if len(raw) > MaxArtifactBytes {
		return one("artifact_too_large", "")
	}
	var a artifactRead
	if strictDecode(raw, &a) != nil {
		return one("artifact_invalid", "")
	}
	wfAny, wf, ok1 := decodeComparison[WorkflowDoc](a.Workflow)
	mAny, md, ok2 := decodeComparison[ManifestDoc](a.Manifest)
	lAny, ld, ok3 := decodeComparison[LockfileDoc](a.Lockfile)
	if _, err := time.Parse("2006-01-02T15:04:05Z", a.FetchedAt); err != nil || !ok1 || !ok2 || !ok3 ||
		a.Schema != Schema || a.Basis != Basis || !equalStrings(a.Statements, Statements) ||
		(a.Outcome != "complete" && a.Outcome != "incomplete") || (a.Outcome == "incomplete") != (a.Stop != nil) ||
		!validFiles(a.Files) || !consistent(a.Files, []any{wfAny, mAny, lAny}) || !listsPresent(wf, md, ld) ||
		!sidesConsistent(&a) {
		return one("artifact_invalid", "")
	}
	in, err := Bind(failedRaw, baselineRaw)
	var ref *pair.Refusal
	if errors.As(err, &ref) {
		return one(ref.Code, "")
	}
	if err != nil {
		return one("artifact_invalid", "") // unreachable: Bind fails only by refusing
	}
	for _, c := range []struct {
		member string
		ok     bool
	}{
		{"failed", sameInput(a.Failed, in.Failed)},
		{"baseline", sameInput(a.Baseline, in.Baseline)},
		{"repository", a.Repository == RepoDoc{ID: in.RepoID, FullName: in.FullName}},
		{"files", a.Files[0].Path == in.FailedWorkflow && a.Files[1].Path == in.BaselineWorkflow},
	} {
		if !c.ok {
			return one("input_mismatch", c.member)
		}
	}
	if a.Failed.HeadSHA != in.Failed.HeadSHA {
		return one("revision_mismatch", "failed")
	}
	if a.Baseline.HeadSHA != in.Baseline.HeadSHA {
		return one("revision_mismatch", "baseline")
	}
	count := func(role, side string) int {
		d := a.Files[2*indexOf(roles, role)+indexOf(sides, side)]
		if d.LineCount == nil {
			return 0
		}
		return *d.LineCount
	}
	if member := citations(wf, md, ld, count); member != "" {
		return one("citation_out_of_range", member)
	}
	canon, err := Encode(&Artifact{
		Schema: a.Schema, Basis: a.Basis, Statements: a.Statements, Outcome: a.Outcome, Stop: a.Stop, FetchedAt: a.FetchedAt,
		Failed: a.Failed, Baseline: a.Baseline, Repository: a.Repository, Files: a.Files,
		Workflow: wfAny, Manifest: mAny, Lockfile: lAny, Requests: a.Requests,
	})
	if err != nil {
		return one("artifact_invalid", "")
	}
	if !bytes.Equal(canon, raw) {
		return one("not_canonical", "")
	}
	return nil
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func sameInput(a, b SideDoc) bool {
	return a.Schema == b.Schema && a.EvidenceSHA256 == b.EvidenceSHA256 && a.RunID == b.RunID &&
		a.RunAttempt == b.RunAttempt && a.JobID == b.JobID
}

// validFiles checks the six file entries' order, statuses, paths, and that
// each status gives exactly the members section 3 lists for it.
func validFiles(files []FileDoc) bool {
	if len(files) != 6 {
		return false
	}
	for i, d := range files {
		if d.Role != roles[i/2] || d.Side != sides[i%2] || !fileStatuses[d.Status] {
			return false
		}
		has := func(mode, blob, bytes, sha, text, lines, reason, at bool) bool {
			return (d.Mode != "") == mode && (d.BlobSHA != "") == blob && (d.Bytes != nil) == bytes && (d.SHA256 != "") == sha &&
				(d.Text != "") == text && (d.LineCount != nil) == lines && (d.Reason != "") == reason && (d.At != 0) == at &&
				(!d.BOM || d.Status == "fetched")
		}
		ok := false
		switch d.Status {
		case "fetched":
			ok = has(true, true, true, true, true, true, false, false) && (d.Mode == "100644" || d.Mode == "100755") &&
				(d.Text == "utf8" || d.Text == "not_utf8") && hexSHA(d.BlobSHA, 40) && hexSHA(d.SHA256, 64)
		case "missing", "tree_truncated":
			ok = has(false, false, false, false, false, false, false, true) && d.At > 0
		case "not_regular":
			ok = has(false, false, false, false, false, false, true, true) && d.At > 0 &&
				map[string]bool{"symlink": true, "submodule": true, "directory": true, "other": true}[d.Reason]
		case "too_large":
			ok = has(false, true, true, false, false, false, false, false) && hexSHA(d.BlobSHA, 40) && *d.Bytes > 512<<10
		case "unsupported_encoding":
			ok = has(false, true, false, false, false, false, false, false) && hexSHA(d.BlobSHA, 40)
		default: // not_fetched, not_requested, revision_unavailable
			ok = has(false, false, false, false, false, false, false, false)
		}
		if !ok {
			return false
		}
	}
	for r := 1; r < 3; r++ {
		f, b := files[2*r], files[2*r+1]
		if f.Path != b.Path || (f.Path == "") != (f.Status == "not_requested") || (b.Path == "") != (b.Status == "not_requested") ||
			(f.Path != "" && !ValidPath(roles[r], f.Path)) {
			return false
		}
	}
	return files[0].Path != "" && files[1].Path != ""
}

func hexSHA(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// consistent checks each comparison against its two files, as Build derives
// it: a file-level reason exactly when the files require one, and otherwise
// a comparison or one of that role's own reasons.
func consistent(files []FileDoc, comparisons []any) bool {
	for r, c := range comparisons {
		f, b := files[2*r], files[2*r+1]
		want := ""
		switch {
		case f.Status == "not_requested":
			want = "not_requested"
		case f.Status != "fetched" || b.Status != "fetched":
			want = "file_unavailable"
		case f.Text != "utf8" || b.Text != "utf8":
			want = "not_utf8"
		}
		nc, isNC := c.(*NotCompared)
		switch {
		case want != "" && (!isNC || nc.Reason != want):
			return false
		case want == "" && isNC && !notComparedFor[roles[r]][nc.Reason]:
			return false
		}
		// same_bytes follows from the two files' digests.
		same := f.SHA256 == b.SHA256
		switch d := c.(type) {
		case *WorkflowDoc:
			if d.SameBytes != same {
				return false
			}
		case *ManifestDoc:
			if d.SameBytes != same {
				return false
			}
		case *LockfileDoc:
			if d.SameBytes != same {
				return false
			}
		}
	}
	return true
}

// sidesConsistent checks each side's files against its root tree and the
// outcome: a walked file needs the side's tree; revision_unavailable is given
// to every requested file of a side without one; not_fetched appears only in
// an incomplete supplement; and the workflow is always requested.
func sidesConsistent(a *artifactRead) bool {
	if a.Files[0].Status == "not_requested" || a.Files[1].Status == "not_requested" {
		return false
	}
	for si, tree := range []string{a.Failed.TreeSHA, a.Baseline.TreeSHA} {
		if tree != "" && !hexSHA(tree, 40) {
			return false
		}
		unavailable := 0
		requested := 0
		for r := range roles {
			d := a.Files[2*r+si]
			switch d.Status {
			case "not_requested":
				continue
			case "not_fetched":
				if a.Outcome == "complete" {
					return false
				}
			case "revision_unavailable":
				unavailable++
			default: // walked from the root tree
				if tree == "" {
					return false
				}
			}
			requested++
		}
		if unavailable > 0 && (tree != "" || unavailable != requested) {
			return false
		}
	}
	return true
}

// listsPresent checks that a compared comparison holds every list, and
// notes that count at least one.
func listsPresent(wf *WorkflowDoc, md *ManifestDoc, ld *LockfileDoc) bool {
	notes := func(n Sides[map[string]int]) bool {
		for _, m := range []map[string]int{n.Failed, n.Baseline} {
			if m == nil {
				return false
			}
			for _, v := range m {
				if v < 1 {
					return false
				}
			}
		}
		return true
	}
	if wf != nil {
		if wf.Hunks == nil || wf.Lines == nil || wf.Steps == nil {
			return false
		}
		for _, s := range wf.Steps {
			if s.Keys == nil {
				return false
			}
		}
	}
	if md != nil && (md.Changes == nil || !notes(md.Notes)) {
		return false
	}
	if ld != nil {
		if ld.Changes == nil || !notes(ld.Notes) {
			return false
		}
		for _, c := range ld.Changes {
			if c.Fields == nil {
				return false
			}
		}
	}
	return true
}

// citations returns the member whose citation is out of range, or "".
func citations(wf *WorkflowDoc, md *ManifestDoc, ld *LockfileDoc, count func(role, side string) int) string {
	inFile := func(role, side string, line int) bool { return line >= 1 && line <= count(role, side) }
	if wf != nil {
		f, b := count("workflow", "failed"), count("workflow", "baseline")
		if wf.ChangedLines.Failed > f || wf.ChangedLines.Baseline > b || len(wf.Hunks) > wf.HunksTotal ||
			len(wf.Lines) > wf.ChangedLines.Failed+wf.ChangedLines.Baseline || len(wf.Steps) > wf.StepsTouched {
			return "workflow"
		}
		for _, h := range wf.Hunks {
			for _, r := range []struct {
				rg Range
				n  int
			}{{h.Baseline, b}, {h.Failed, f}} {
				if r.rg.Start < 1 || r.rg.Count < 0 || r.rg.Start+r.rg.Count-1 > r.n || r.rg.Start > r.n+1 {
					return "workflow.hunks"
				}
			}
		}
		for _, l := range wf.Lines {
			if (l.Side != "failed" && l.Side != "baseline") || !inFile("workflow", l.Side, l.Line) {
				return "workflow.lines"
			}
		}
		for _, s := range wf.Steps {
			if (s.Side != "failed" && s.Side != "baseline") || !inFile("workflow", s.Side, s.Start) || !inFile("workflow", s.Side, s.End) || s.End < s.Start {
				return "workflow.steps"
			}
		}
	}
	if md != nil {
		if len(md.Changes) > md.Totals.Added+md.Totals.Removed+md.Totals.Changed {
			return "manifest"
		}
		for _, c := range md.Changes {
			if (c.Failed != nil && !inFile("manifest", "failed", c.Failed.Line)) || (c.Baseline != nil && !inFile("manifest", "baseline", c.Baseline.Line)) {
				return "manifest.changes"
			}
		}
	}
	if ld != nil {
		if len(ld.Changes) > ld.Totals.Added+ld.Totals.Removed+ld.Totals.Changed {
			return "lockfile"
		}
		for _, c := range ld.Changes {
			if (c.Failed != nil && !inFile("lockfile", "failed", c.Failed.Line)) || (c.Baseline != nil && !inFile("lockfile", "baseline", c.Baseline.Line)) {
				return "lockfile.changes"
			}
		}
	}
	return ""
}

// VerifySources rebuilds a supplement from the bound inputs and the same
// fetched bytes, at its own fetched_at, and compares the bytes. It is how
// the tests check citations and digests against the files themselves.
func VerifySources(raw []byte, in *Inputs, manifest, lockfile string, f *github.SourceFetch) []Problem {
	var a struct {
		FetchedAt string `json:"fetched_at"`
	}
	if json.Unmarshal(raw, &a) != nil {
		return []Problem{{Code: "artifact_invalid"}}
	}
	t, err := time.Parse("2006-01-02T15:04:05Z", a.FetchedAt)
	if err != nil {
		return []Problem{{Code: "artifact_invalid"}}
	}
	_, want, err := Build(in, manifest, lockfile, f, t)
	if err != nil || !bytes.Equal(raw, want) {
		return []Problem{{Code: "sources_mismatch"}}
	}
	return nil
}
