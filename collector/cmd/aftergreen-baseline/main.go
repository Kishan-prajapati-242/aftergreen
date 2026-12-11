// Command aftergreen-baseline captures one pinned successful job of a public
// GitHub Actions push run as a provisional baseline for one pinned failed job
// of the same repository, and writes it as a success artifact
// (contracts/go/bundle/validate_success.go).
//
//	aftergreen-baseline [-auth none|gh] -failed-job JOB_ID -job JOB_ID -out FILE \
//	    https://github.com/OWNER/REPO/actions/runs/FAILED_RUN_ID/attempts/N \
//	    https://github.com/OWNER/REPO/actions/runs/BASELINE_RUN_ID/attempts/N
//
// Both URLs must name their attempt, and both jobs must be given: nothing is
// chosen. Before anything is requested, FILE must not exist, and its directory
// must exist and allow a file to be created and hard-linked there (a probe
// file and a hard link to it are created and removed). The command re-reads
// both runs, attempts and complete job lists without a credential, makes the
// pairing checks and checks the artifact's metadata as its validator does.
// Only when all of that passes does it request the baseline job's log, with
// -auth gh on the job-log request only, and keep it in memory. The artifact is
// redacted, selected, validated and checked for the credential, then written
// to FILE with mode 0600: to a temporary file in FILE's directory first,
// synced, and then linked to FILE, which must not exist. A failure at any step
// leaves no artifact at FILE. A temporary or probe file that cannot be removed
// is reported on stderr, and a temporary file is also noted in the report, in
// fixed text that says how its name starts but does not print it, because it
// holds the name the user chose for FILE. A process killed during the probe or the
// write can also leave them. The probe files are empty; the temporary file,
// .FILE.tmp-*, holds some or all of the redacted artifact. The artifact is
// provisional: whether the whole baseline run finished before the failed run
// started is unresolved, and it is not a comparison.
//
// Stdout gets the capture report as JSON: IDs, the repository's owner and
// name as given in the URLs, timestamps, counts, hashes and fixed text; never
// log text, or a job, step, workflow or branch name. When the write fails,
// the report says so: its outcome is stopped, at stage write. Package log's
// output is discarded.
//
// Exit status: 0 when the artifact was written; 1 when nothing was written;
// 2 for invalid arguments or an unusable FILE (nothing was requested); 3 when
// the artifact was written but the report could not be printed.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"aftergreen/collector/github"
)

type captureFunc func(ctx context.Context, failed, baseline github.RunRef, lim github.Limits, auth string, created time.Time) (*github.CaptureReport, []byte, error)

// Replaced in tests to simulate a failing write, a racing file and a file
// that cannot be removed.
var (
	syncFile   = func(f *os.File) error { return f.Sync() }
	linkFile   = os.Link
	removeFile = os.Remove
)

func main() {
	os.Exit(mainWith(os.Args[1:], github.CaptureBaseline))
}

// mainWith is main with its arguments and capture given. SIGPIPE is ignored,
// so that printing the report to a closed pipe fails with EPIPE instead of
// killing the process; after a write the exit status is then 3.
func mainWith(argv []string, capture captureFunc) int {
	signal.Ignore(syscall.SIGPIPE)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return run(ctx, argv, os.Stdout, os.Stderr, capture)
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer, capture captureFunc) int {
	log.SetOutput(io.Discard) // nothing may reach stderr through package log (Go's HTTP/2 code)
	fl := flag.NewFlagSet("aftergreen-baseline", flag.ContinueOnError)
	fl.SetOutput(stderr)
	auth := fl.String("auth", "none", `"none" (unauthenticated) or "gh" (the GitHub CLI's github.com login, for the job-log request only)`)
	failedJob := fl.String("failed-job", "", "ID of the pinned failed job")
	job := fl.String("job", "", "ID of the pinned successful job")
	out := fl.String("out", "", "path of the artifact to write; it must not exist, and its directory must")
	fl.Usage = func() {
		fmt.Fprintln(stderr, "usage: aftergreen-baseline [-auth none|gh] -failed-job JOB_ID -job JOB_ID -out FILE FAILED_RUN_URL/attempts/N BASELINE_RUN_URL/attempts/N")
		fl.PrintDefaults()
	}
	if err := fl.Parse(args); err != nil {
		return 2
	}
	bad := func(format string, a ...any) int {
		fmt.Fprintf(stderr, "aftergreen-baseline: "+format+"\n", a...)
		return 2
	}
	if fl.NArg() != 2 {
		fl.Usage()
		return 2
	}
	if *auth != "none" && *auth != "gh" {
		return bad(`-auth must be "none" or "gh"`)
	}
	failed, err := github.ParseRunURL(fl.Arg(0))
	if err != nil {
		return bad("invalid failed run URL: %v", err)
	}
	baseline, err := github.ParseRunURL(fl.Arg(1))
	if err != nil {
		return bad("invalid baseline run URL: %v", err)
	}
	if failed.Attempt == 0 || baseline.Attempt == 0 {
		return bad("both run URLs must name their attempt (/attempts/N)")
	}
	if failed.JobID, err = github.ParseID(*failedJob); err != nil {
		return bad("invalid -failed-job: %v", err)
	}
	if baseline.JobID, err = github.ParseID(*job); err != nil {
		return bad("invalid -job: %v", err)
	}
	if *out == "" {
		return bad("-out is required")
	}
	if err := checkTarget(*out); err != nil {
		return bad("%v", err)
	}

	rep, raw, err := capture(ctx, failed, baseline, github.DefaultLimits(), *auth, time.Now())
	if err != nil {
		return bad("%v", err)
	}
	code := 1
	switch {
	case rep.Outcome == "captured" && len(raw) == 0:
		// Not expected: a captured outcome carries its artifact.
		rep.Outcome, rep.Artifact = "stopped", nil
		rep.Stop = &github.Stop{Stage: "write", Code: "artifact_missing", Detail: "the capture reported an artifact but returned none; nothing was written"}
	case rep.Outcome == "captured":
		leftover, err := writeAtomic(*out, raw)
		if err != nil {
			// The report must not describe an artifact that is not there.
			rep.Outcome, rep.Artifact = "stopped", nil
			rep.Stop = &github.Stop{Stage: "write", Code: "artifact_not_written", Detail: err.Error()}
		} else {
			code = 0
		}
		if leftover != "" {
			rep.Notes = append(rep.Notes, "A temporary file in the directory of -out could not be removed. It holds some or all of the artifact. Its name starts with a dot and the name of -out, followed by .tmp-.")
			fmt.Fprintln(stderr, "aftergreen-baseline: a temporary file in the directory of -out could not be removed; remove by hand the file whose name starts with a dot and the name of -out, followed by .tmp-")
		}
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false) // terminal output; the report holds no free text from GitHub
	if err := enc.Encode(rep); err != nil {
		if code == 0 {
			fmt.Fprintln(stderr, "aftergreen-baseline: the artifact was written, but the report could not be printed:", err)
			return 3
		}
		fmt.Fprintln(stderr, "aftergreen-baseline:", err)
		return 1
	}
	if rep.Stop != nil {
		fmt.Fprintf(stderr, "aftergreen-baseline: %s at %s: %s\n", rep.Stop.Code, rep.Stop.Stage, rep.Stop.Detail)
	}
	return code
}

// checkTarget refuses a path that exists, and a directory that does not
// exist, in which a file cannot be created, or which does not support the
// hard link the write needs. It creates a probe file and a link to it, and
// removes both.
func checkTarget(path string) error {
	if _, err := os.Lstat(path); err == nil {
		return errors.New("-out exists; it is never overwritten")
	} else if !errors.Is(err, fs.ErrNotExist) {
		return errors.New("-out cannot be checked")
	}
	dir := filepath.Dir(path)
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		return errors.New("the directory of -out does not exist")
	}
	probe, err := os.CreateTemp(dir, "."+filepath.Base(path)+".probe-*")
	if err != nil {
		return errors.New("a file cannot be created in the directory of -out")
	}
	name := probe.Name()
	probe.Close()
	linkErr := linkFile(name, name+".link")
	left := linkErr == nil && removeFile(name+".link") != nil
	if removeFile(name) != nil {
		left = true
	}
	switch {
	case left:
		return errors.New("a probe file in the directory of -out could not be removed; remove by hand the files whose names start with a dot and the name of -out, followed by .probe-")
	case linkErr != nil:
		return errors.New("a hard link could not be made in the directory of -out; the write needs one so that it never overwrites a file")
	}
	return nil
}

// writeAtomic writes b to a new file at path with mode 0600, never partly and
// never over an existing file: a temporary file in path's directory is
// written, synced and closed, then linked to path, which fails if path
// exists, and removed. On any error path is not created. It returns the base
// name of the temporary file when that file could not be removed; the
// command never prints it, because it holds the name the user chose. A process
// killed between the creation and the removal of the temporary file also
// leaves it behind.
func writeAtomic(path string, b []byte) (leftover string, err error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return "", errors.New("a temporary file could not be created in the directory of -out")
	}
	name := tmp.Name()
	defer func() {
		// Once linked, the artifact stays under path.
		if removeFile(name) != nil {
			leftover = filepath.Base(name)
		}
	}()
	if err = tmp.Chmod(0o600); err == nil {
		if _, err = tmp.Write(b); err == nil {
			err = syncFile(tmp)
		}
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", errors.New("writing the temporary file failed")
	}
	if err = linkFile(name, path); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return "", errors.New("-out appeared while the artifact was written; it was not overwritten")
		}
		return "", errors.New("the artifact could not be linked into place")
	}
	// Best effort: sync the directory so the new name survives a crash. The
	// artifact is in place either way.
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		d.Sync()
		d.Close()
	}
	return "", nil
}
