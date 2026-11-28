package source

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	"aftergreen/collector/github"
	"aftergreen/collector/logbundle"
)

// fileText is a fetched file's bytes as numbered (section 3).
type fileText struct {
	raw   []byte // as received
	data  []byte // after a leading byte-order mark is dropped
	bom   bool
	utf8  bool
	lines [][]byte // logbundle.SplitLines(data)
	kept  []logbundle.TextLine
}

func newFileText(raw []byte) *fileText {
	t := &fileText{raw: raw, data: raw}
	if bytes.HasPrefix(raw, []byte("\xEF\xBB\xBF")) {
		t.data, t.bom = raw[3:], true
	}
	t.utf8 = utf8.Valid(t.data)
	t.lines = logbundle.SplitLines(t.data)
	return t
}

// keptLines cleans and redacts the whole file once, when text is needed.
func (t *fileText) keptLines() []logbundle.TextLine {
	if t.kept == nil {
		t.kept = logbundle.SanitizeText(t.data)
	}
	return t.kept
}

// keptLine is line n (from 1) as kept text.
func (t *fileText) keptLine(n int) Kept { return keptOf(t.keptLines()[n-1]) }

// lineClean reports whether line n is kept whole and unchanged: not
// withheld, not too long to be scanned, and not changed by redaction.
func (t *fileText) lineClean(n int) bool {
	l := t.keptLines()[n-1]
	return !l.Withheld && !l.TooLong && !l.Redacted
}

// keptValue keeps a value found on the given lines: a name or value of a
// JSON file, or a step's name, id or uses value (section 5). It is withheld
// when any of its lines is not clean, because a rule can match the line
// around a value, such as the name a secret is assigned to, without matching
// the value alone.
func (t *fileText) keptValue(s string, lines ...int) Kept {
	long := false
	for _, n := range lines {
		if n < 1 || n > len(t.lines) {
			continue
		}
		l := t.keptLines()[n-1]
		if l.Withheld || l.Redacted {
			return Kept{Withheld: "redacted"}
		}
		long = long || l.TooLong
	}
	if long {
		return Kept{Withheld: "too_long"} // the line was too long to be scanned
	}
	return keptOf(logbundle.SanitizeString(s))
}

// keptName keeps a job ID or a key's name, which the workflow grammar of
// section 4.2 restricts to a key. It is withheld only when its line is.
func (t *fileText) keptName(s string, n int) Kept {
	if n >= 1 && n <= len(t.lines) && t.keptLines()[n-1].Withheld {
		return Kept{Withheld: "redacted"}
	}
	return keptOf(logbundle.SanitizeString(s))
}

// citedSHA is line n's SHA-256, given only for a clean line: the digest of a
// redacted, withheld or unscanned line would let a guessed secret be
// confirmed.
func (t *fileText) citedSHA(n int) string {
	if !t.lineClean(n) {
		return ""
	}
	return t.lineSHA(n)
}

func keptOf(l logbundle.TextLine) Kept {
	switch {
	case l.Withheld:
		return Kept{Withheld: "redacted"}
	case l.TooLong:
		return Kept{Withheld: "too_long"}
	}
	return Kept{Text: l.Text}
}

func (t *fileText) lineSHA(n int) string {
	sum := sha256.Sum256(t.lines[n-1])
	return hex.EncodeToString(sum[:])
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// Build assembles the supplement from the bound inputs and what the requests
// established. It returns the artifact and its canonical encoding. It must
// not be called when the fetch is fatal or the repository was not checked.
func Build(in *Inputs, manifest, lockfile string, f *github.SourceFetch, fetchedAt time.Time) (*Artifact, []byte, error) {
	if f == nil || f.Fatal || !f.RepositoryChecked || len(f.Sides) != 2 {
		return nil, nil, errors.New("nothing may be written for this fetch")
	}
	if !fetchMatches(in, manifest, lockfile, f) {
		return nil, nil, errors.New("the fetch is not for these inputs")
	}
	a := &Artifact{
		Schema: Schema, Basis: Basis, Statements: Statements, Outcome: "complete",
		FetchedAt: fetchedAt.UTC().Format("2006-01-02T15:04:05Z"),
		Failed:    in.Failed, Baseline: in.Baseline,
		Repository: RepoDoc{ID: in.RepoID, FullName: in.FullName},
		Files:      []FileDoc{}, Requests: []RequestDoc{},
	}
	if f.Stop != nil {
		a.Outcome = "incomplete"
		a.Stop = &StopDoc{Stage: f.Stop.Stage, Code: f.Stop.Code, HTTPStatus: f.Stop.HTTPStatus}
	}
	a.Failed.TreeSHA, a.Baseline.TreeSHA = f.Sides[0].Tree, f.Sides[1].Tree
	texts := map[string]*fileText{} // role + "/" + side, fetched files only
	for _, role := range roles {
		for si, side := range sides {
			sf := sourceFile(f.Sides[si], role)
			d := FileDoc{Role: role, Side: side, Path: sf.Path, Status: sf.Status, Reason: sf.Reason, At: sf.At}
			switch sf.Status {
			case "fetched":
				t := newFileText(sf.Bytes)
				n, size := len(t.lines), int64(len(sf.Bytes))
				d.Mode, d.BlobSHA, d.Bytes, d.SHA256, d.LineCount, d.BOM = sf.Mode, sf.BlobSHA, &size, sha256Hex(sf.Bytes), &n, t.bom
				d.Text = "utf8"
				if !t.utf8 {
					d.Text = "not_utf8"
				}
				texts[role+"/"+side] = t
			case "too_large":
				size := sf.Size
				d.BlobSHA, d.Bytes = sf.BlobSHA, &size
			case "unsupported_encoding":
				d.BlobSHA = sf.BlobSHA
			}
			a.Files = append(a.Files, d)
		}
	}
	pairOf := func(role string) (*fileText, *fileText, string) {
		reason := ""
		fd, bd := a.Files[2*indexOf(roles, role)], a.Files[2*indexOf(roles, role)+1]
		switch {
		case fd.Status == "not_requested":
			reason = "not_requested"
		case fd.Status != "fetched" || bd.Status != "fetched":
			reason = "file_unavailable"
		case fd.Text != "utf8" || bd.Text != "utf8":
			reason = "not_utf8"
		}
		return texts[role+"/failed"], texts[role+"/baseline"], reason
	}
	ft, bt, reason := pairOf("workflow")
	a.Workflow = compareWorkflow(bt, ft, reason)
	ft, bt, reason = pairOf("manifest")
	a.Manifest = compareManifest(bt, ft, reason)
	ft, bt, reason = pairOf("lockfile")
	a.Lockfile = compareLockfile(bt, ft, reason)
	for _, r := range f.Requests {
		a.Requests = append(a.Requests, RequestDoc{Stage: r.Stage, Route: r.Route, Status: r.Status})
	}
	raw, err := Encode(a)
	if err != nil {
		return nil, nil, err
	}
	return a, raw, nil
}

// fetchMatches reports whether f was made for the bound inputs and paths:
// each side's head commit, and each role's path.
func fetchMatches(in *Inputs, manifest, lockfile string, f *github.SourceFetch) bool {
	want := []struct {
		name, commit, workflow string
	}{{"failed", in.Failed.HeadSHA, in.FailedWorkflow}, {"baseline", in.Baseline.HeadSHA, in.BaselineWorkflow}}
	for i, w := range want {
		s := f.Sides[i]
		if s.Name != w.name || s.Commit != w.commit || len(s.Files) != len(roles) {
			return false
		}
		paths := []string{w.workflow, manifest, lockfile}
		for j, sf := range s.Files {
			if sf.Role != roles[j] || sf.Path != paths[j] {
				return false
			}
		}
	}
	return true
}

func sourceFile(s github.SourceSideResult, role string) github.SourceFile {
	for _, f := range s.Files {
		if f.Role == role {
			return f
		}
	}
	return github.SourceFile{Role: role, Status: "not_requested"} // unreachable: Spec lists every role
}

func indexOf(list []string, v string) int {
	for i, x := range list {
		if x == v {
			return i
		}
	}
	return -1
}

// ErrTooLarge is returned when a supplement would exceed MaxArtifactBytes.
var ErrTooLarge = errors.New("the supplement would exceed the size limit")

// Encode is the canonical encoding (section 6): two-space indentation and a
// final newline.
func Encode(a *Artifact) ([]byte, error) {
	b, err := json.MarshalIndent(a, "", "  ")
	if err != nil {
		return nil, err
	}
	b = append(b, '\n')
	if len(b) > MaxArtifactBytes {
		return nil, fmt.Errorf("%w: %d bytes; the limit is %d", ErrTooLarge, len(b), MaxArtifactBytes)
	}
	return b, nil
}
