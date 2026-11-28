// Command aftergreen-source writes a source context supplement
// (contracts/source-context-v0.md) for one failed bundle v1 and the success
// artifact v0 captured as its baseline. It reads each run's workflow file
// and, when named, one npm manifest and one lockfile, at each run's head
// commit, and lists line-cited differences from the baseline to the failed
// run. These are run-head source context: a run's head SHA does not prove
// what its job checked out, nothing here is job-checkout evidence, and no
// difference is called the cause of the failure.
//
//	aftergreen-source [-manifest PATH] [-lockfile PATH] -out FILE FAILED_BUNDLE.json BASELINE.json
//	aftergreen-source -check SUPPLEMENT FAILED_BUNDLE.json BASELINE.json
//
// Both inputs are validated and bound as aftergreen-pair does before anything
// is requested. Before that, FILE must lie under a directory named imports,
// must not exist, and its directory must allow a file to be created and
// hard-linked there (a probe file and a link to it are created and removed).
// The requests are unauthenticated GETs to https://api.github.com only. The
// fetched bytes stay in memory. The supplement keeps selected text, cleaned
// and redacted, which redaction cannot guarantee to be free of secrets; it is
// written with mode 0600 to a temporary file in FILE's directory, synced, and
// then linked to FILE, which must not exist. A failure leaves nothing at FILE.
//
// Stdout gets a summary that keeps no source text: no path, name, job, step,
// key or value. -check checks a supplement against the two inputs offline.
//
// Exit status: 0 when the supplement was written, complete or incomplete, or
// when -check finds no problem; 1 when the inputs are refused, nothing was
// written, or -check finds a problem; 2 for invalid arguments or an unusable
// FILE, when nothing is requested; 3 when the supplement was written but the
// summary could not be printed. Errors print fixed text, and at most the
// name, without its directory, of a temporary file this command created.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/pair"
	"aftergreen/collector/source"
	"aftergreen/contracts/bundle"
)

// Replaced in tests: no test makes a network request.
var (
	fetchSources = github.FetchSources
	now          = time.Now
)

const usageLine = "usage: aftergreen-source [-manifest PATH] [-lockfile PATH] -out FILE FAILED_BUNDLE.json BASELINE.json | -check SUPPLEMENT FAILED_BUNDLE.json BASELINE.json"

// main ignores SIGPIPE, so that a summary that cannot be printed gives exit
// status 3 instead of killing the process after the supplement is written.
func main() {
	signal.Ignore(syscall.SIGPIPE)
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	log.SetOutput(io.Discard) // nothing may reach stderr through package log (Go's HTTP/2 code)
	fl := flag.NewFlagSet("aftergreen-source", flag.ContinueOnError)
	fl.SetOutput(io.Discard) // the flag package's messages repeat the argument
	manifest := fl.String("manifest", "", "")
	lockfile := fl.String("lockfile", "", "")
	out := fl.String("out", "", "")
	check := fl.String("check", "", "")
	usage := func() int {
		fmt.Fprintln(stderr, usageLine)
		return 2
	}
	if fl.Parse(args) != nil || fl.NArg() != 2 {
		return usage()
	}
	set := map[string]bool{}
	fl.Visit(func(f *flag.Flag) { set[f.Name] = true })
	if set["check"] {
		if set["out"] || set["manifest"] || set["lockfile"] || *check == "" {
			return usage()
		}
		return runCheck(*check, fl.Arg(0), fl.Arg(1), stdout, stderr)
	}
	if *out == "" || (set["manifest"] && !source.ValidPath("manifest", *manifest)) || (set["lockfile"] && !source.ValidPath("lockfile", *lockfile)) {
		return usage()
	}
	target, err := usableTarget(*out, stderr)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: "+err.Error())
		return 2
	}
	failed, err := readBounded(fl.Arg(0), bundle.MaxInputBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: cannot read the failed bundle")
		return 2
	}
	baseline, err := readBounded(fl.Arg(1), bundle.MaxInputBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: cannot read the baseline")
		return 2
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	in, err := source.Bind(failed, baseline)
	var ref *pair.Refusal
	if errors.As(err, &ref) {
		enc.Encode(source.Refused(ref))
		return 1
	}
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: the inputs could not be bound")
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	began := now()
	f := fetchSources(ctx, source.Spec(in, *manifest, *lockfile), github.DefaultLimits())
	// An interrupt writes nothing, like a stop that may write nothing.
	if f.Fatal || !f.RepositoryChecked || (f.Stop != nil && f.Stop.Code == "cancelled") {
		enc.Encode(source.Stopped(f))
		return 1
	}
	a, raw, err := source.Build(in, *manifest, *lockfile, f, began)
	if err != nil {
		if errors.Is(err, source.ErrTooLarge) {
			enc.Encode(source.TooLarge(f))
			return 1
		}
		fmt.Fprintln(stderr, "aftergreen-source: the supplement could not be built")
		return 1
	}
	if err := writeArtifact(target, raw, stderr); err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: "+err.Error())
		return 1
	}
	if enc.Encode(source.Summarize(a, raw, f)) != nil {
		return 3
	}
	return 0
}

func runCheck(path, failedPath, baselinePath string, stdout, stderr io.Writer) int {
	raw, err := readBounded(path, source.MaxArtifactBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: cannot read the supplement")
		return 2
	}
	failed, err := readBounded(failedPath, bundle.MaxInputBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: cannot read the failed bundle")
		return 2
	}
	baseline, err := readBounded(baselinePath, bundle.MaxInputBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-source: cannot read the baseline")
		return 2
	}
	problems := source.Check(raw, failed, baseline)
	if problems == nil {
		problems = []source.Problem{}
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	enc.Encode(map[string]any{"schema": source.Schema, "checked": len(problems) == 0, "problems": problems})
	if len(problems) > 0 {
		return 1
	}
	return 0
}

// usableTarget checks FILE before anything is requested: absent, in an
// existing directory under a directory named imports after symbolic links are
// resolved, where a file can be created and hard-linked. It returns FILE in
// the resolved directory, which is where the supplement is written. It does
// not consult git.
func usableTarget(out string, stderr io.Writer) (string, error) {
	abs, err := filepath.Abs(out)
	if err != nil {
		return "", errors.New("the output path cannot be resolved")
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(abs))
	if err != nil {
		return "", errors.New("the output directory does not exist")
	}
	abs = filepath.Join(dir, filepath.Base(abs))
	under := false
	for d := dir; ; d = filepath.Dir(d) {
		if filepath.Base(d) == "imports" {
			under = true
			break
		}
		if filepath.Dir(d) == d {
			break
		}
	}
	if !under {
		return "", errors.New("the output file must lie under a directory named imports")
	}
	if _, err := os.Lstat(abs); !errors.Is(err, os.ErrNotExist) {
		return "", errors.New("the output file already exists or cannot be checked")
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return "", errors.New("the output directory does not exist")
	}
	// The probe's name is longer than the temporary file's, so a name that
	// fits here fits when the supplement is written.
	probe, err := os.CreateTemp(dir, "."+filepath.Base(abs)+".probe-*")
	if err != nil {
		return "", errors.New("the output directory does not allow a file to be created there with this name")
	}
	name := probe.Name()
	probe.Close()
	defer removeOrReport(name, stderr)
	if err := os.Link(name, name+"-link"); err != nil {
		return "", errors.New("the output directory does not allow a hard link")
	}
	removeOrReport(name+"-link", stderr)
	return abs, nil
}

// removeOrReport removes a file this command created, and gives its name,
// without its directory, on stderr when that fails.
func removeOrReport(name string, stderr io.Writer) {
	if err := os.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintln(stderr, "aftergreen-source: a file this command created could not be removed from FILE's directory: "+filepath.Base(name))
	}
}

// writeArtifact writes raw to a temporary file with mode 0600, syncs it, and
// links it to target, which must not exist.
func writeArtifact(target string, raw []byte, stderr io.Writer) error {
	tmp, err := os.CreateTemp(filepath.Dir(target), "."+filepath.Base(target)+".tmp-*")
	if err != nil {
		return errors.New("the temporary file could not be created; nothing was written")
	}
	name := tmp.Name()
	defer removeOrReport(name, stderr) // it holds the redacted supplement
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return errors.New("the temporary file's mode could not be set; nothing was written")
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return errors.New("the supplement could not be written; nothing was written")
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return errors.New("the supplement could not be synced; nothing was written")
	}
	if err := tmp.Close(); err != nil {
		return errors.New("the supplement could not be closed; nothing was written")
	}
	if err := os.Link(name, target); err != nil {
		return errors.New("the output file appeared or could not be linked; nothing was written")
	}
	return nil
}

func readBounded(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}
