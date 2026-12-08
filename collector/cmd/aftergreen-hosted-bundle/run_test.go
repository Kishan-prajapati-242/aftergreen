package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/logbundle"
	"aftergreen/contracts/bundle"
)

// Offline tests of produce, natively. The WebAssembly build is compared with
// the native one by web/scripts/bundle-wasm.test.mjs.

var fakeToken = "ghp_" + strings.Repeat("Q7", 18) // an invented sentinel, assembled at run time

func testLog() []byte {
	var b bytes.Buffer
	for i := 1; i <= 300; i++ {
		fmt.Fprintf(&b, "2026-12-05T14:00:%02d.0000000Z step output L%04d\n", i%60, i)
	}
	b.WriteString("2026-12-05T14:01:00.0000000Z env GITHUB_TOKEN=" + fakeToken + "\n")
	b.WriteString("2026-12-05T14:01:01.0000000Z Error: expect(received).toBe(expected)\n")
	b.WriteString("2026-12-05T14:01:02.0000000Z ##[error]Process completed with exit code 1.")
	return b.Bytes()
}

// read is the hosted read the page would send for log, as a map so that a
// test can change any member.
func read(log []byte) map[string]any {
	sum := sha256.Sum256(log)
	return map[string]any{
		"api_version": "2026-03-10",
		"created_at":  "2026-12-07T12:00:00.250Z",
		"repository":  map[string]any{"id": 1001, "full_name": "example-org/example-repo", "visibility": "public"},
		"workflow":    map[string]any{"id": 2001, "path": ".github/workflows/ci.yml"},
		"run": map[string]any{"id": 3001, "attempt": 2, "attempt_started_at": "2026-12-05T13:59:00.000Z", "event": "push",
			"branch": "main", "head_sha": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b"},
		"job": map[string]any{"id": 4001, "name": "test (chromium) [U+202E]x", "status": "completed", "conclusion": "failure",
			"started_at": "2026-12-05T14:00:00.000Z", "completed_at": "2026-12-05T14:01:03.000Z"},
		"log": map[string]any{"received_bytes": len(log), "received_sha256": hex.EncodeToString(sum[:]), "extent": "complete"},
	}
}

func encode(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestProduce(t *testing.T) {
	log := testLog()
	r := produce(encode(t, read(log)), log)
	if r.Refusal != nil {
		t.Fatalf("refused: %+v", r.Refusal)
	}
	v := bundle.ValidateV2(r.Bundle)
	if !v.Accepted() || v.EvidenceSHA256 != r.Summary.EvidenceSHA256 {
		t.Fatalf("the bundle does not validate: %s at %s", v.Code, v.Pointer)
	}
	if bytes.Contains(r.Bundle, []byte("Q7Q7Q7Q7")) {
		t.Fatal("the bundle holds the sentinel")
	}
	// The same as BuildV2 on the same facts: produce adds nothing of its own.
	sum := sha256.Sum256(log)
	in := logbundle.Input{
		RepoID: 1001, FullName: "example-org/example-repo", Public: true, WorkflowID: 2001, WorkflowPath: ".github/workflows/ci.yml",
		RunID: 3001, RunAttempt: 2, AttemptStartedAt: "2026-12-05T13:59:00Z", Event: "push", Branch: "main",
		HeadSHA: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", JobID: 4001, JobName: "test (chromium) [U+202E]x", JobConclusion: "failure",
		JobStartedAt: "2026-12-05T14:00:00Z", JobCompletedAt: "2026-12-05T14:01:03Z", LabelsNotObtained: true, MetadataAuthentication: "github_app_user",
		Log: logbundle.Log{Obtained: true, Extent: "complete", Authentication: "github_app_user", Transfer: "relayed", Bytes: log,
			ReceivedBytes: int64(len(log)), SHA256: hex.EncodeToString(sum[:])},
	}
	want, _, err := logbundle.BuildV2(in, logbundle.Options{EvidenceClass: "collected_public", Tool: "aftergreen-hosted",
		APIVersion: "2026-03-10", CreatedAt: time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)})
	if err != nil || !bytes.Equal(want, r.Bundle) {
		t.Fatalf("produce differs from BuildV2 (%v)", err)
	}
	for _, s := range []string{`"created_at":"2026-12-07T12:00:00Z"`, `"attempt_started_at":"2026-12-05T13:59:00Z"`, `"transfer":"relayed"`} {
		if !bytes.Contains(r.Bundle, []byte(s)) {
			t.Errorf("the bundle lacks %s", s)
		}
	}
}

func TestProduceRefusals(t *testing.T) {
	log := testLog()
	for name, c := range map[string]struct {
		edit    func(m map[string]any, log *[]byte)
		code    string
		pointer string
	}{
		"unknown member":   {func(m map[string]any, _ *[]byte) { m["token"] = "x" }, RefuseRequest, ""},
		"not public":       {func(m map[string]any, _ *[]byte) { m["repository"].(map[string]any)["visibility"] = "private" }, RefuseRequest, ""},
		"in progress":      {func(m map[string]any, _ *[]byte) { m["job"].(map[string]any)["status"] = "in_progress" }, RefuseNotFailed, ""},
		"succeeded":        {func(m map[string]any, _ *[]byte) { m["job"].(map[string]any)["conclusion"] = "success" }, RefuseNotFailed, ""},
		"one byte changed": {func(_ map[string]any, l *[]byte) { (*l)[10] ^= 1 }, RefuseBytesMismatch, ""},
		"one byte short":   {func(_ map[string]any, l *[]byte) { *l = (*l)[:len(*l)-1] }, RefuseBytesMismatch, ""},
		"pull request":     {func(m map[string]any, _ *[]byte) { m["run"].(map[string]any)["event"] = "pull_request" }, RefuseNotRepresentable, "/runs/0/event"},
		"no branch":        {func(m map[string]any, _ *[]byte) { m["run"].(map[string]any)["branch"] = nil }, RefuseNotRepresentable, "/runs/0/branch"},
		"marked branch":    {func(m map[string]any, _ *[]byte) { m["run"].(map[string]any)["branch"] = "main[U+202E]" }, RefuseNotRepresentable, "/runs/0/branch"},
		"no workflow path": {func(m map[string]any, _ *[]byte) { m["workflow"].(map[string]any)["path"] = nil }, RefuseNotRepresentable, "/runs/0/workflow/path"},
		"no repository id": {func(m map[string]any, _ *[]byte) { m["repository"].(map[string]any)["id"] = nil }, RefuseNotRepresentable, "/runs/0/repository/id"},
		"no workflow id":   {func(m map[string]any, _ *[]byte) { m["workflow"].(map[string]any)["id"] = nil }, RefuseNotRepresentable, "/runs/0/workflow/id"},
		"no job start":     {func(m map[string]any, _ *[]byte) { m["job"].(map[string]any)["started_at"] = nil }, RefuseNotRepresentable, "/runs/0/job/started_at"},
		"no job name":      {func(m map[string]any, _ *[]byte) { m["job"].(map[string]any)["name"] = nil }, RefuseNotRepresentable, "/runs/0/job/name"},
		"fraction of second": {func(m map[string]any, _ *[]byte) {
			m["job"].(map[string]any)["started_at"] = "2026-12-05T14:00:00.500Z"
		}, RefuseNotRepresentable, "/runs/0/job/started_at"},
		"not UTC": {func(m map[string]any, _ *[]byte) {
			m["job"].(map[string]any)["started_at"] = "2026-12-05T14:00:00+01:00"
		}, RefuseRequest, ""},
		"no created_at":   {func(m map[string]any, _ *[]byte) { delete(m, "created_at") }, RefuseRequest, ""},
		"unknown extent":  {func(m map[string]any, _ *[]byte) { m["log"].(map[string]any)["extent"] = "whole" }, RefuseNotRepresentable, "/sources/0/extent"},
		"bad api version": {func(m map[string]any, _ *[]byte) { m["api_version"] = "2026-02-30" }, RefuseNotRepresentable, "/collection/api_version"},
	} {
		l := bytes.Clone(log)
		m := read(l)
		c.edit(m, &l)
		r := produce(encode(t, m), l)
		if r.Refusal == nil || r.Refusal.Code != c.code || r.Refusal.Pointer != c.pointer || r.Bundle != nil || r.recovered {
			t.Errorf("%s: got %+v, want %s at %q", name, r.Refusal, c.code, c.pointer)
			continue
		}
		// A refusal names fields and codes, never a value.
		if d := r.Refusal.Detail; strings.Contains(d, "Q7Q7") || strings.Contains(d, "example-") || strings.Contains(d, "main") || strings.Contains(d, "L0001") {
			t.Errorf("%s: the refusal shows a value: %q", name, d)
		}
	}
	for name, c := range map[string]struct{ read, log []byte }{
		"not JSON":      {[]byte("{"), log},
		"trailing data": {append(encode(t, read(log)), []byte(" {}")...), log},
		"an array":      {[]byte("[]"), log},
		"read too long": {bytes.Repeat([]byte(" "), MaxReadBytes+1), log},
		"log too long":  {encode(t, read(log)), make([]byte, MaxLogBytes+1)},
	} {
		if r := produce(c.read, c.log); r.Refusal == nil || r.Refusal.Code != RefuseRequest {
			t.Errorf("%s: got %+v", name, r.Refusal)
		}
	}
}

func TestSafelyRecovers(t *testing.T) {
	r := safely(func() result { panic("boom") })
	if !r.recovered || r.Refusal == nil || r.Refusal.Code != RefuseDefect {
		t.Fatalf("got %+v", r)
	}
}
