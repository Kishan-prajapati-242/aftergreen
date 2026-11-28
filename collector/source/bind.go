package source

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"aftergreen/collector/github"
	"aftergreen/collector/pair"
)

// Inputs are the values of a validated, bound pair that a supplement binds
// to (section 1).
type Inputs struct {
	Failed, Baseline SideDoc
	RepoID           int64
	FullName         string
	Owner, Repo      string
	// Each run's workflow.path.
	FailedWorkflow, BaselineWorkflow string
}

type runFields struct {
	Repository struct {
		ID       int64  `json:"id"`
		FullName string `json:"full_name"`
	} `json:"repository"`
	Workflow struct {
		Path string `json:"path"`
	} `json:"workflow"`
	RunID      int64  `json:"run_id"`
	RunAttempt int64  `json:"run_attempt"`
	HeadSHA    string `json:"head_sha"`
	Job        struct {
		ID int64 `json:"id"`
	} `json:"job"`
}

var fullNameRE = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})$`)

// Bind validates and binds the two inputs exactly as aftergreen-pair does. A
// refusal is returned as a *pair.Refusal.
func Bind(failedRaw, baselineRaw []byte) (*Inputs, error) {
	r, err := pair.Compare(failedRaw, baselineRaw)
	if err != nil {
		return nil, err
	}
	var f struct {
		Runs []runFields `json:"runs"`
	}
	var b struct {
		Run runFields `json:"run"`
	}
	if json.Unmarshal(failedRaw, &f) != nil || len(f.Runs) != 1 || json.Unmarshal(baselineRaw, &b) != nil {
		return nil, errors.New("decoding accepted inputs") // unreachable: both were validated
	}
	fr, br := f.Runs[0], b.Run
	owner, repo, ok := splitFullName(fr.Repository.FullName)
	if !ok {
		// The input contracts allow a name of "." or "..", which would
		// change the API route.
		return nil, &pair.Refusal{Code: "repository_name_unusable"}
	}
	side := func(d pair.Document, run runFields) SideDoc {
		return SideDoc{Schema: d.Schema, EvidenceSHA256: d.EvidenceSHA256, RunID: run.RunID,
			RunAttempt: run.RunAttempt, JobID: run.Job.ID, HeadSHA: run.HeadSHA}
	}
	return &Inputs{
		Failed: side(r.Failed, fr), Baseline: side(r.Baseline, br),
		RepoID: fr.Repository.ID, FullName: fr.Repository.FullName, Owner: owner, Repo: repo,
		FailedWorkflow: fr.Workflow.Path, BaselineWorkflow: br.Workflow.Path,
	}, nil
}

// splitFullName splits a repository's full name into the owner and name of
// its API route. A name of "." or "..", which the input contracts' pattern
// allows, would change the route, so it is refused.
func splitFullName(full string) (string, string, bool) {
	m := fullNameRE.FindStringSubmatch(full)
	if m == nil || m[2] == "." || m[2] == ".." {
		return "", "", false
	}
	return m[1], m[2], true
}

var segmentRE = regexp.MustCompile(`^[A-Za-z0-9._@+-]{1,100}$`)

// ValidPath reports whether p may be requested as the manifest or lockfile
// (section 1).
func ValidPath(role, p string) bool {
	last := map[string]string{"manifest": "package.json", "lockfile": "package-lock.json"}[role]
	if last == "" || len(p) > 256 {
		return false
	}
	segs := strings.Split(p, "/")
	if len(segs) > 8 || segs[len(segs)-1] != last {
		return false
	}
	for _, s := range segs {
		if !segmentRE.MatchString(s) || s == "." || s == ".." || s == ".git" {
			return false
		}
	}
	return true
}

// Spec is the request plan for the inputs: each run's workflow, and the
// manifest and lockfile paths when given ("" when not).
func Spec(in *Inputs, manifest, lockfile string) github.SourceSpec {
	files := func(workflow string) []github.SourceFileSpec {
		return []github.SourceFileSpec{{Role: "workflow", Path: workflow}, {Role: "manifest", Path: manifest}, {Role: "lockfile", Path: lockfile}}
	}
	return github.SourceSpec{Owner: in.Owner, Repo: in.Repo, RepoID: in.RepoID, Sides: []github.SourceSideSpec{
		{Name: "failed", Commit: in.Failed.HeadSHA, Files: files(in.FailedWorkflow)},
		{Name: "baseline", Commit: in.Baseline.HeadSHA, Files: files(in.BaselineWorkflow)},
	}}
}
