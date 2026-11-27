package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"aftergreen/collector/github"
)

// The preview is replaced by a stand-in, so no test reaches the network.

const okURL = "https://github.com/probe-test/fixture/actions/runs/1001/attempts/2"

type call struct {
	n   int
	ref github.RunRef
	lim github.Limits
}

func standIn(c *call, rep *github.CandidatesReport) previewFunc {
	return func(ctx context.Context, ref github.RunRef, lim github.Limits) *github.CandidatesReport {
		c.n++
		c.ref, c.lim = ref, lim
		return rep
	}
}

func TestInvalidArgumentsRequestNothing(t *testing.T) {
	for _, args := range [][]string{
		{},
		{okURL, okURL},
		{"https://example.com/probe-test/fixture/actions/runs/1001"},
		{"https://github.com/probe-test/fixture/actions/runs/1001?x=1"},
		{"-job", "0", okURL},
		{"-job", "abc", okURL},
		{"-auth", "gh", okURL}, // there is no credential option
		{"-unknown", okURL},
	} {
		var c call
		var out, errb bytes.Buffer
		if code := run(context.Background(), args, &out, &errb, standIn(&c, nil)); code != 2 || c.n != 0 || out.Len() != 0 {
			t.Errorf("%q: exit %d, %d previews, stdout %q; want 2, none, empty", args, code, c.n, out.String())
		}
	}
}

func TestPassesTheReferenceAndDefaultLimits(t *testing.T) {
	var c call
	var out, errb bytes.Buffer
	rep := &github.CandidatesReport{Report: github.CandidatesReportName, Outcome: "complete", Candidates: []*github.Candidate{}}
	if code := run(context.Background(), []string{"-job", "2002", okURL}, &out, &errb, standIn(&c, rep)); code != 0 {
		t.Fatalf("exit %d, stderr %q", code, errb.String())
	}
	want := github.RunRef{Owner: "probe-test", Repo: "fixture", RunID: 1001, Attempt: 2, JobID: 2002}
	if c.n != 1 || c.ref != want || c.lim != github.DefaultLimits() {
		t.Errorf("%d previews of %+v with %+v; want one of %+v with the default limits", c.n, c.ref, c.lim, want)
	}
	var got github.CandidatesReport
	if err := json.Unmarshal(out.Bytes(), &got); err != nil || got.Report != github.CandidatesReportName || got.Outcome != "complete" {
		t.Errorf("stdout %q is not the report (%v)", out.String(), err)
	}
}

func TestExitStatusFollowsTheOutcome(t *testing.T) {
	for _, tc := range []struct {
		outcome string
		stop    *github.Stop
		code    int
	}{
		{"complete", nil, 0},
		{"incomplete", &github.Stop{Stage: "candidates", Code: "rate_limited", Detail: "primary rate limit"}, 1},
		{"stopped", &github.Stop{Stage: "attempt", Code: "run_not_eligible", Detail: "not a failed push"}, 1},
	} {
		var c call
		var out, errb bytes.Buffer
		rep := &github.CandidatesReport{Outcome: tc.outcome, Stop: tc.stop, Candidates: []*github.Candidate{}}
		code := run(context.Background(), []string{okURL}, &out, &errb, standIn(&c, rep))
		if code != tc.code {
			t.Errorf("%s: exit %d; want %d", tc.outcome, code, tc.code)
		}
		if tc.stop != nil && !strings.Contains(errb.String(), tc.stop.Code+" at "+tc.stop.Stage) {
			t.Errorf("%s: stderr %q lacks the stop", tc.outcome, errb.String())
		}
	}
}

// TestOutputIsBounded: stdout is exactly one JSON document; stderr is empty
// for a complete preview, and for a stop holds one line, plus the failed
// job IDs of a job choice (at most 50, as the library caps them) and a count.
func TestOutputIsBounded(t *testing.T) {
	ids := make([]int64, 50)
	for i := range ids {
		ids[i] = int64(3000 + i)
	}
	for _, tc := range []struct {
		rep   *github.CandidatesReport
		code  int
		lines int
	}{
		{&github.CandidatesReport{Outcome: "complete", Candidates: []*github.Candidate{}}, 0, 0},
		{&github.CandidatesReport{Outcome: "incomplete", Candidates: []*github.Candidate{},
			Stop: &github.Stop{Stage: "candidate_jobs", Code: "request_limit", Detail: "the limit of 30 requests per collection was reached"}}, 1, 1},
		{&github.CandidatesReport{Outcome: "stopped", Candidates: []*github.Candidate{},
			Stop:   &github.Stop{Stage: "select", Code: "job_choice_required", Detail: "75 jobs failed"},
			Failed: &github.FailedRun{Jobs: &github.JobCounts{FailedCount: 75, FailedJobIDs: ids}}}, 1, 1 + 1 + 50 + 1},
	} {
		var c call
		var out, errb bytes.Buffer
		if code := run(context.Background(), []string{okURL}, &out, &errb, standIn(&c, tc.rep)); code != tc.code {
			t.Errorf("%s: exit %d; want %d", tc.rep.Outcome, code, tc.code)
		}
		dec := json.NewDecoder(&out)
		var v map[string]any
		if err := dec.Decode(&v); err != nil {
			t.Errorf("%s: stdout is not a JSON document: %v", tc.rep.Outcome, err)
		}
		if err := dec.Decode(&v); err != io.EOF {
			t.Errorf("%s: stdout holds more than one JSON document (%v)", tc.rep.Outcome, err)
		}
		lines := 0
		if s := strings.TrimRight(errb.String(), "\n"); s != "" {
			lines = len(strings.Split(s, "\n"))
		}
		if lines != tc.lines {
			t.Errorf("%s: %d stderr lines; want %d:\n%s", tc.rep.Outcome, lines, tc.lines, errb.String())
		}
	}
}

func TestJobChoiceListsIDs(t *testing.T) {
	var c call
	var out, errb bytes.Buffer
	rep := &github.CandidatesReport{Outcome: "stopped", Candidates: []*github.Candidate{},
		Stop:   &github.Stop{Stage: "select", Code: "job_choice_required", Detail: "2 jobs failed"},
		Failed: &github.FailedRun{Jobs: &github.JobCounts{FailedCount: 2, FailedJobIDs: []int64{2002, 2003}}}}
	if code := run(context.Background(), []string{okURL}, &out, &errb, standIn(&c, rep)); code != 1 {
		t.Fatalf("exit %d", code)
	}
	for _, want := range []string{"-job 2002", "-job 2003"} {
		if !strings.Contains(errb.String(), want) {
			t.Errorf("stderr %q lacks %q", errb.String(), want)
		}
	}
}
