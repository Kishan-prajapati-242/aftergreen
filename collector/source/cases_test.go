package source

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"aftergreen/collector/github"
)

// The synthetic cases of contracts/cases-source-context-v0. Their expected
// results are this implementation's output, recorded with -update-cases once
// the hand-written tests passed. check.py in that directory recomputes them
// from the sources, as a second implementation of the contract.

var updateCases = flag.Bool("update-cases", false, "rewrite the expected results of contracts/cases-source-context-v0")

const sourceCases = "../../contracts/cases-source-context-v0"

var caseFiles = map[string]string{"workflow": "workflow.yml", "manifest": "package.json", "lockfile": "package-lock.json"}

type sourceCaseManifest struct {
	Schema   string `json:"schema"`
	Contract string `json:"contract"`
	Note     string `json:"note"`
	Inputs   struct {
		Failed   string `json:"failed"`
		Baseline string `json:"baseline"`
	} `json:"inputs"`
	Paths map[string]string `json:"paths"`
	Cases []struct {
		ID      string `json:"id"`
		Note    string `json:"note"`
		Missing *struct {
			Role string `json:"role"`
			Side string `json:"side"`
		} `json:"missing"`
		Kept *struct {
			Secrets []string `json:"secrets"`
			// role -> side -> the lines redaction must change or withhold
			Lines map[string]map[string]struct {
				Redacted []int `json:"redacted"`
				Withheld []int `json:"withheld"`
			} `json:"lines"`
		} `json:"kept"`
		Expect string `json:"expect"`
	} `json:"cases"`
}

type expectedDoc struct {
	Files    []FileDoc `json:"files"`
	Workflow any       `json:"workflow"`
	Manifest any       `json:"manifest"`
	Lockfile any       `json:"lockfile"`
}

func TestSourceCases(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(sourceCases, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m sourceCaseManifest
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil || m.Schema != "aftergreen.source-context-cases.v0" || m.Contract != Schema {
		t.Fatalf("manifest: %v %q %q", err, m.Schema, m.Contract)
	}
	failedRaw, err1 := os.ReadFile(filepath.Join(sourceCases, m.Inputs.Failed))
	baselineRaw, err2 := os.ReadFile(filepath.Join(sourceCases, m.Inputs.Baseline))
	if err1 != nil || err2 != nil {
		t.Fatal(err1, err2)
	}
	in, err := Bind(failedRaw, baselineRaw)
	if err != nil || in.FailedWorkflow != m.Paths["workflow"] || in.BaselineWorkflow != m.Paths["workflow"] {
		t.Fatalf("inputs: %v, workflow paths %q %q", err, in.FailedWorkflow, in.BaselineWorkflow)
	}
	seen := map[string]bool{}
	for _, c := range m.Cases {
		if seen[c.ID] {
			t.Fatalf("case %q repeats", c.ID)
		}
		seen[c.ID] = true
		t.Run(c.ID, func(t *testing.T) {
			f := &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{}}
			paths := map[string]string{}
			for _, side := range sides {
				res := github.SourceSideResult{Name: side, Commit: map[string]string{"failed": in.Failed.HeadSHA, "baseline": in.Baseline.HeadSHA}[side],
					Tree: strings.Repeat(map[string]string{"failed": "f", "baseline": "b"}[side], 40), Revision: "resolved"}
				for _, role := range roles {
					p := filepath.Join(sourceCases, "sources", c.ID, side, caseFiles[role])
					data, err := os.ReadFile(p)
					missing := c.Missing != nil && c.Missing.Role == role && c.Missing.Side == side
					switch {
					case err == nil:
						res.Files = append(res.Files, fetched(role, m.Paths[role], data))
						paths[role] = m.Paths[role]
					case !errors.Is(err, fs.ErrNotExist):
						t.Fatal(err)
					case missing:
						res.Files = append(res.Files, github.SourceFile{Role: role, Path: m.Paths[role], Status: "missing", At: 1})
						paths[role] = m.Paths[role]
					default:
						res.Files = append(res.Files, github.SourceFile{Role: role, Status: "not_requested"})
					}
				}
				f.Sides = append(f.Sides, res)
			}
			// A role is requested on both sides or on neither.
			for _, side := range f.Sides {
				for _, sf := range side.Files {
					if (sf.Status == "not_requested") != (paths[sf.Role] == "") {
						t.Fatalf("%s is requested on one side only", sf.Role)
					}
				}
			}
			a, artifact, err := Build(in, paths["manifest"], paths["lockfile"], f, fixedTime)
			if err != nil {
				t.Fatal(err)
			}
			got, err := json.MarshalIndent(expectedDoc{a.Files, a.Workflow, a.Manifest, a.Lockfile}, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			got = append(got, '\n')
			path := filepath.Join(sourceCases, c.Expect)
			if *updateCases {
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, got, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("%v (run with -update-cases to create it)", err)
			}
			if !bytes.Equal(got, want) {
				t.Errorf("the result differs from %s", c.Expect)
			}
			if p := Check(artifact, failedRaw, baselineRaw); p != nil {
				t.Errorf("the supplement does not check: %+v", p)
			}
			if p := VerifySources(artifact, in, paths["manifest"], paths["lockfile"], f); p != nil {
				t.Errorf("the supplement does not verify against its sources: %+v", p)
			}
			if c.Kept != nil {
				for _, s := range c.Kept.Secrets {
					if bytes.Contains(artifact, []byte(s)) {
						t.Errorf("the supplement keeps %q", s)
					}
				}
				lines := map[string]LineDoc{}
				if wf, ok := a.Workflow.(*WorkflowDoc); ok {
					for _, l := range wf.Lines {
						lines[l.Side+"/"+itoa(l.Line)] = l
					}
				}
				for side, d := range c.Kept.Lines["workflow"] {
					for _, n := range d.Redacted {
						if l, ok := lines[side+"/"+itoa(n)]; !ok || !strings.Contains(l.Text.Text, "[REDACTED:") || l.LineSHA256 != "" {
							t.Errorf("workflow %s line %d: %+v; want redacted text and no digest", side, n, l)
						}
					}
					for _, n := range d.Withheld {
						if l, ok := lines[side+"/"+itoa(n)]; !ok || l.Text.Withheld != "redacted" || l.LineSHA256 != "" {
							t.Errorf("workflow %s line %d: %+v; want withheld and no digest", side, n, l)
						}
					}
				}
				// A manifest entry whose name is on a declared line keeps
				// neither its name, nor its value, nor a digest.
				if md, ok := a.Manifest.(*ManifestDoc); ok {
					for side, d := range c.Kept.Lines["manifest"] {
						declared := map[int]bool{}
						for _, n := range d.Redacted {
							declared[n] = true
						}
						for _, ch := range md.Changes {
							s := ch.Failed
							if side == "baseline" {
								s = ch.Baseline
							}
							// The name is kept from the failed side when the
							// entry is there, otherwise from the baseline.
							namedHere := (side == "failed") == (ch.Failed != nil)
							if s != nil && declared[s.Line] && (s.Value.Withheld == "" || s.LineSHA256 != "" || (namedHere && ch.Name.Withheld == "")) {
								t.Errorf("manifest %s line %d: %+v; want the name, value and digest withheld", side, s.Line, ch)
							}
						}
					}
				}
			}
		})
	}
	if len(m.Cases) < 12 {
		t.Errorf("%d cases; want at least 12", len(m.Cases))
	}
}

func itoa(n int) string { return strconv.Itoa(n) }
