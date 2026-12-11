// Command aftergreen-hosted-bundle is the bundle producer (logbundle.BuildV2)
// compiled to WebAssembly for the hosted site's web build, so that a job log
// received through the site becomes a bundle v2 in the user's browser tab,
// by the same numbering, cleaning, redaction and selection code as
// aftergreen-collect. Build it with
//
//	GOOS=js GOARCH=wasm go build -trimpath -buildvcs=false -ldflags=-s -o bundle.wasm ./cmd/aftergreen-hosted-bundle
//
// produce is all that the page can ask of it: what the site read (a JSON
// object, hostedRead) and the bytes its server relayed, in; one bundle and
// its summary, or one refusal, out. It reads no file, makes no request,
// prints nothing and keeps no state between calls. Built natively, the
// command runs produce on two files (main_other.go), so that tests can
// compare the two builds' output byte for byte.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"aftergreen/collector/logbundle"
)

// Limits on what produce takes. MaxLogBytes is the hosted site's job-log
// limit (LIMITS.logBytesMax in contracts/ts/account-api-v0.ts): its server
// keeps at most that many bytes of a log. main_js.go copies at most one byte
// more of each argument, so that a longer one is refused by its length.
const (
	MaxReadBytes = 16 * 1024
	MaxLogBytes  = 2 * 1024 * 1024
)

// Fixed claims of a hosted read (contracts/go/bundle/validate_v2.go): the run, attempt
// and job metadata and the log's link were requested with the signed-in
// user's GitHub App user access token, and the site's server downloaded the
// log and relayed its bytes.
const (
	Tool           = "aftergreen-hosted"
	Authentication = "github_app_user"
	Transfer       = "relayed"
)

// hostedRead is what the page tells the producer, from the site's account
// API: the investigation's run read (RunSnapshot) and the job-log response's
// headers. Every member is required; an unknown one is refused. A value the
// site did not get (null in its JSON) arrives as zero or "", and the
// bundle's own rules then refuse it (MetadataError), so nothing is filled in.
type hostedRead struct {
	APIVersion string `json:"api_version"`
	CreatedAt  string `json:"created_at"`
	Repository struct {
		ID         int64  `json:"id"`
		FullName   string `json:"full_name"`
		Visibility string `json:"visibility"`
	} `json:"repository"`
	Workflow struct {
		ID   int64  `json:"id"`
		Path string `json:"path"`
	} `json:"workflow"`
	Run struct {
		ID               int64  `json:"id"`
		Attempt          int64  `json:"attempt"`
		AttemptStartedAt string `json:"attempt_started_at"`
		Event            string `json:"event"`
		Branch           string `json:"branch"`
		HeadSHA          string `json:"head_sha"`
	} `json:"run"`
	Job struct {
		ID          int64  `json:"id"`
		Name        string `json:"name"`
		Status      string `json:"status"`
		Conclusion  string `json:"conclusion"`
		StartedAt   string `json:"started_at"`
		CompletedAt string `json:"completed_at"`
	} `json:"job"`
	Log struct {
		ReceivedBytes  int64  `json:"received_bytes"`
		ReceivedSHA256 string `json:"received_sha256"`
		Extent         string `json:"extent"`
	} `json:"log"`
}

// Refusal codes, for the page to explain. Detail holds field names, JSON
// Pointers and the bundle validator's codes, never a value from the read or
// the log.
const (
	RefuseRequest          = "invalid_request"   // the page's request does not have the form above: a defect of the page
	RefuseBytesMismatch    = "bytes_mismatch"    // the bytes are not the count and SHA-256 the server reported
	RefuseNotFailed        = "job_not_failed"    // the job is not a completed, failed job
	RefuseNotRepresentable = "not_representable" // bundle v2 cannot hold the read's metadata (Pointer says where)
	RefuseRangeLimit       = "range_limit"       // logbundle.ErrRangeLimit
	RefuseDefect           = "producer_defect"   // anything else, a recovered panic included
)

type Refusal struct {
	Code    string `json:"code"`
	Pointer string `json:"pointer,omitempty"` // with not_representable: the bundle member refused
	Detail  string `json:"detail"`
}

type result struct {
	Bundle  []byte             // the bundle's bytes, as logbundle.BuildV2 wrote them
	Summary *logbundle.Summary // with Bundle
	Refusal *Refusal           // or this
	// A panic was recovered (the refusal is then producer_defect). The page
	// is not told; the tests are.
	recovered bool
}

func refuse(code, pointer, detail string) result {
	return result{Refusal: &Refusal{Code: code, Pointer: pointer, Detail: detail}}
}

// wholeSecond is a timestamp as the site writes them (ISO 8601 in UTC, from
// JavaScript's toISOString) in the bundle's form, YYYY-MM-DDTHH:MM:SSZ. A
// time with a fraction of a second is refused rather than rounded, as one
// the bundle cannot hold, at its member (pointer): GitHub's times are whole
// seconds. "" stays "", for the bundle's rules to refuse.
func wholeSecond(s, field, pointer string) (string, *Refusal) {
	if s == "" {
		return "", nil
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil || s[len(s)-1] != 'Z' {
		return "", &Refusal{Code: RefuseRequest, Detail: field + " is not a UTC timestamp"}
	}
	if t.Nanosecond() != 0 {
		return "", &Refusal{Code: RefuseNotRepresentable, Pointer: pointer, Detail: field + " is not a whole second"}
	}
	return t.UTC().Format("2006-01-02T15:04:05Z"), nil
}

// produce builds the bundle v2 for one hosted read.
func produce(readJSON, logBytes []byte) result {
	return safely(func() result {
		if len(readJSON) > MaxReadBytes {
			return refuse(RefuseRequest, "", "the read is too large")
		}
		if len(logBytes) > MaxLogBytes {
			return refuse(RefuseRequest, "", "the log is longer than the site's limit")
		}
		var rd hostedRead
		dec := json.NewDecoder(bytes.NewReader(readJSON))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&rd); err != nil {
			return refuse(RefuseRequest, "", "the read is not the expected JSON object")
		}
		if _, err := dec.Token(); err == nil {
			return refuse(RefuseRequest, "", "the read is followed by more data")
		}
		if rd.Repository.Visibility != "public" {
			return refuse(RefuseRequest, "", "the repository was not read as public")
		}
		if rd.Job.Status != "completed" || rd.Job.Conclusion != "failure" {
			return refuse(RefuseNotFailed, "", "the job is not a completed job whose conclusion is failure")
		}
		// The server's findings, checked against the bytes given. A mismatch
		// is reported, not built: the producer cannot tell which is right.
		sum := sha256.Sum256(logBytes)
		if rd.Log.ReceivedBytes != int64(len(logBytes)) || rd.Log.ReceivedSHA256 != hex.EncodeToString(sum[:]) {
			return refuse(RefuseBytesMismatch, "", "the bytes given are not the count and SHA-256 the server reported")
		}
		created, err := time.Parse(time.RFC3339Nano, rd.CreatedAt)
		if err != nil || rd.CreatedAt[len(rd.CreatedAt)-1] != 'Z' {
			return refuse(RefuseRequest, "", "created_at is not a UTC timestamp")
		}
		for _, t := range []struct {
			field, pointer string
			value          *string
		}{
			{"run.attempt_started_at", "/runs/0/attempt_started_at", &rd.Run.AttemptStartedAt},
			{"job.started_at", "/runs/0/job/started_at", &rd.Job.StartedAt},
			{"job.completed_at", "/runs/0/job/completed_at", &rd.Job.CompletedAt},
		} {
			v, r := wholeSecond(*t.value, t.field, t.pointer)
			if r != nil {
				return result{Refusal: r}
			}
			*t.value = v
		}
		in := logbundle.Input{
			RepoID: rd.Repository.ID, FullName: rd.Repository.FullName, Public: true,
			WorkflowID: rd.Workflow.ID, WorkflowPath: rd.Workflow.Path,
			RunID: rd.Run.ID, RunAttempt: rd.Run.Attempt, AttemptStartedAt: rd.Run.AttemptStartedAt,
			Event: rd.Run.Event, Branch: rd.Run.Branch, HeadSHA: rd.Run.HeadSHA,
			JobID: rd.Job.ID, JobName: rd.Job.Name, JobConclusion: rd.Job.Conclusion,
			JobStartedAt: rd.Job.StartedAt, JobCompletedAt: rd.Job.CompletedAt,
			// The site does not keep a job's labels.
			LabelsNotObtained:      true,
			MetadataAuthentication: Authentication,
			Log: logbundle.Log{
				Obtained: true, Extent: rd.Log.Extent, Authentication: Authentication, Transfer: Transfer,
				Bytes: logBytes, ReceivedBytes: rd.Log.ReceivedBytes, SHA256: rd.Log.ReceivedSHA256,
			},
		}
		opt := logbundle.Options{EvidenceClass: "collected_public", Tool: Tool, APIVersion: rd.APIVersion, CreatedAt: created}
		raw, summary, err := logbundle.BuildV2(in, opt)
		var me *logbundle.MetadataError
		switch {
		case errors.Is(err, logbundle.ErrRangeLimit):
			return refuse(RefuseRangeLimit, "", "the omission reasons do not fit the bundle's 501 omitted ranges")
		case errors.As(err, &me):
			return refuse(RefuseNotRepresentable, me.Pointer, fmt.Sprintf("bundle v2 cannot hold this read (%s)", me.Code))
		case errors.Is(err, logbundle.ErrIncomplete):
			return refuse(RefuseNotRepresentable, "", "bundle v2 cannot hold this read")
		case err != nil:
			return refuse(RefuseDefect, "", "the producer could not build the bundle")
		}
		return result{Bundle: raw, Summary: summary}
	})
}

// safely runs f. A panic would otherwise print a stack trace and stop the
// program; the page gets one fixed refusal instead.
func safely(f func() result) (r result) {
	defer func() {
		if recover() != nil {
			r = refuse(RefuseDefect, "", "the producer could not build the bundle")
			r.recovered = true
		}
	}()
	return f()
}
