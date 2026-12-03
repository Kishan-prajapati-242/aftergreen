// Command aftergreen-retrieve ranks evidence for one investigation question
// (contracts/retrieval-v0.md), offline. It indexes the included log lines of
// a failed bundle v1 and its baseline success artifact, and the kept, changed
// source lines and entries of a source context supplement that checks
// against them. It ranks passages that never cross an omitted or withheld
// line with a deterministic BM25 baseline. A score is retrieval relevance:
// not a probability, a diagnosis or a cause. Source passages are run-head
// source context, not evidence of what a job checked out.
//
//	aftergreen-retrieve -q QUESTION [-k N] [-schema SCHEMA] -out FILE FAILED_BUNDLE BASELINE SUPPLEMENT
//	aftergreen-retrieve -check VIEW FAILED_BUNDLE BASELINE SUPPLEMENT
//
// -schema is aftergreen.retrieval.v0 (the default) or aftergreen.retrieval.v1
// (contracts/retrieval-v1.md): the same ranking, with the question's function
// words and the number of matched passages that share any other word. -check
// rebuilds a view in the version its own schema names, and prints that
// version.
//
// The view holds copied log and source text, so FILE must lie under a
// directory named imports after symbolic links are resolved, must not exist,
// and is written with mode 0600 through a temporary file linked into place.
// Once the inputs are read, an interrupt (SIGINT or SIGTERM) is caught: before
// the write it writes nothing, and during the write it lets the write finish
// and remove its temporary file. A killed process can still leave that file.
// While FILE's directory is checked and the inputs are read, an interrupt
// ends the command by the signal, and one during the check of the directory
// can leave its two empty probe files. Stdout gets a summary with no question
// text, token, path, line text or field. Nothing is requested from any
// network, and no model is called.
//
// Exit status: 0 when the view was written, or -check finds no problem and
// prints its result; 1 when the inputs give no view, an interrupt came after
// the inputs were read and before the write, -check finds a problem, or its
// result cannot be printed; 2 for invalid arguments, an unreadable input or
// an unusable FILE; 3 when the view was written but the summary could not be
// printed. Errors print fixed text only.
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
	"syscall"

	"aftergreen/collector/privatefile"
	"aftergreen/collector/retrieve"
	"aftergreen/collector/source"
	"aftergreen/contracts/bundle"
)

const usageLine = "usage: aftergreen-retrieve -q QUESTION [-k N] [-schema SCHEMA] -out FILE FAILED_BUNDLE BASELINE SUPPLEMENT | -check VIEW FAILED_BUNDLE BASELINE SUPPLEMENT"

func main() {
	os.Exit(mainWith(os.Args[1:]))
}

// mainWith ignores SIGPIPE, so that a summary that cannot be printed gives
// exit status 3 instead of killing the process after the view is written.
func mainWith(args []string) int {
	signal.Ignore(syscall.SIGPIPE)
	return run(args, os.Stdout, os.Stderr)
}

// beforeWrite runs after the view is built and before the interrupt check;
// tests replace it.
var beforeWrite = func(context.Context) {}

func run(args []string, stdout, stderr io.Writer) int {
	log.SetOutput(io.Discard)
	fl := flag.NewFlagSet("aftergreen-retrieve", flag.ContinueOnError)
	fl.SetOutput(io.Discard) // the flag package's messages repeat the argument
	q := fl.String("q", "", "")
	k := fl.Int("k", retrieve.DefaultK, "")
	out := fl.String("out", "", "")
	check := fl.String("check", "", "")
	schema := fl.String("schema", retrieve.Schema, "")
	usage := func() int {
		fmt.Fprintln(stderr, usageLine)
		return 2
	}
	if fl.Parse(args) != nil || fl.NArg() != 3 {
		return usage()
	}
	set := map[string]bool{}
	fl.Visit(func(f *flag.Flag) { set[f.Name] = true })
	if set["check"] {
		// A view is checked in the version it names; -schema would suggest
		// otherwise.
		if set["out"] || set["q"] || set["k"] || set["schema"] || *check == "" {
			return usage()
		}
		return runCheck(*check, fl.Args(), stdout, stderr)
	}
	if *out == "" || !set["q"] || *k < 1 || *k > retrieve.MaxK || (*schema != retrieve.Schema && *schema != retrieve.SchemaV1) {
		return usage()
	}
	build, refused := retrieve.Build, retrieve.Refused
	if *schema == retrieve.SchemaV1 {
		build, refused = retrieve.BuildV1, retrieve.RefusedV1
	}
	pw := privatefile.Writer{Command: "aftergreen-retrieve", Stderr: stderr}
	target, err := pw.Target(*out)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieve: "+err.Error())
		return 2
	}
	inputs, code := readInputs(fl.Args(), stderr)
	if code != 0 {
		return code
	}
	// From here on an interrupt is caught, not fatal: it stops the command
	// before the write, and cannot cut the write short. A read that blocks,
	// such as one from a FIFO, can still be interrupted, because it comes
	// before this.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	v, raw, err := build(inputs[0], inputs[1], inputs[2], *q, *k)
	var ref *retrieve.Refusal
	switch {
	case errors.As(err, &ref):
		enc.Encode(refused(ref))
		return 1
	case errors.Is(err, retrieve.ErrTooLarge):
		enc.Encode(refused(&retrieve.Refusal{Code: "view_too_large"}))
		return 1
	case err != nil:
		fmt.Fprintln(stderr, "aftergreen-retrieve: the view could not be built")
		return 1
	}
	beforeWrite(ctx)
	if ctx.Err() != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieve: interrupted; nothing was written")
		return 1
	}
	if err := pw.Write(target, raw); err != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieve: "+err.Error())
		return 1
	}
	if enc.Encode(retrieve.Summarize(v, raw)) != nil {
		return 3
	}
	return 0
}

func runCheck(path string, args []string, stdout, stderr io.Writer) int {
	view, err := readBounded(path, retrieve.MaxViewBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieve: cannot read the view")
		return 2
	}
	inputs, code := readInputs(args, stderr)
	if code != 0 {
		return code
	}
	problems := retrieve.Check(view, inputs[0], inputs[1], inputs[2])
	if problems == nil {
		problems = []retrieve.Problem{}
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	// A result that was not printed must not pass as a check: exit 1.
	if enc.Encode(map[string]any{"schema": retrieve.CheckedSchema(view), "checked": len(problems) == 0, "problems": problems}) != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieve: the check result could not be printed")
		return 1
	}
	if len(problems) > 0 {
		return 1
	}
	return 0
}

// readInputs reads the failed bundle, the baseline and the supplement, each
// bounded one byte over its limit, so that a longer file is refused as too
// large by its validator.
func readInputs(paths []string, stderr io.Writer) ([3][]byte, int) {
	var out [3][]byte
	names := []string{"the failed bundle", "the baseline", "the supplement"}
	limits := []int64{bundle.MaxInputBytes + 1, bundle.MaxInputBytes + 1, source.MaxArtifactBytes + 1}
	for i, p := range paths {
		b, err := readBounded(p, limits[i])
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-retrieve: cannot read "+names[i])
			return out, 2
		}
		out[i] = b
	}
	return out, 0
}

func readBounded(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}
