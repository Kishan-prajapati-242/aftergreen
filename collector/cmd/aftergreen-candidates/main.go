// Command aftergreen-candidates makes one bounded, read-only, unauthenticated
// preview of earlier successful push runs that a person could review as a
// baseline for one failed job of a public GitHub Actions push run, and prints
// it as JSON on stdout.
//
//	aftergreen-candidates [-job JOB_ID] https://github.com/OWNER/REPO/actions/runs/RUN_ID[/attempts/N]
//
// It reads the failed run, attempt and jobs as aftergreen-probe does, selects
// one failed job, makes one search for successful push runs of the same
// workflow and branch created before the failed run, and lists the jobs of at
// most 5 of them. Each listed run gets fixed checks with the results pass,
// fail, unknown or not_checked, and the state candidate, not_candidate or
// unknown. It never chooses a baseline, never reads a log and never sends a
// credential. It prints IDs, timestamps, counts, fixed text and the owner and
// repository names of the URL as validated: no job name, branch, path,
// label, commit message, e-mail address or other free text from GitHub. It
// refuses to run when GODEBUG turns on Go's HTTP/2 debug logging, and
// package log's output is discarded.
//
// Exit status: 0 when the preview is complete, whether or not it lists a
// candidate; 1 when it stopped or is incomplete; 2 for invalid arguments
// (nothing was requested).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"syscall"

	"aftergreen/collector/github"
)

type previewFunc func(ctx context.Context, ref github.RunRef, lim github.Limits) *github.CandidatesReport

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr, github.PreviewCandidates)
	stop()
	os.Exit(code)
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer, preview previewFunc) int {
	log.SetOutput(io.Discard) // nothing may reach stderr through package log (Go's HTTP/2 code)
	fs := flag.NewFlagSet("aftergreen-candidates", flag.ContinueOnError)
	fs.SetOutput(stderr)
	job := fs.String("job", "", "ID of the failed job to compare (needed when several jobs failed)")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "usage: aftergreen-candidates [-job JOB_ID] https://github.com/OWNER/REPO/actions/runs/RUN_ID[/attempts/N]")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return 2
	}
	ref, err := github.ParseRunURL(fs.Arg(0))
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-candidates: invalid run URL:", err)
		return 2
	}
	if *job != "" {
		if ref.JobID, err = github.ParseID(*job); err != nil {
			fmt.Fprintln(stderr, "aftergreen-candidates: invalid -job:", err)
			return 2
		}
	}
	rep := preview(ctx, ref, github.DefaultLimits())
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false) // terminal output; the report holds no free text from GitHub
	if err := enc.Encode(rep); err != nil {
		fmt.Fprintln(stderr, "aftergreen-candidates:", err)
		return 1
	}
	if rep.Outcome == "complete" {
		return 0
	}
	if s := rep.Stop; s != nil {
		fmt.Fprintf(stderr, "aftergreen-candidates: %s at %s: %s\n", s.Code, s.Stage, s.Detail)
		if s.Code == "job_choice_required" && rep.Failed != nil && rep.Failed.Jobs != nil {
			jobs := rep.Failed.Jobs
			fmt.Fprintln(stderr, "failed jobs (rerun with one of these; aftergreen-probe shows their names):")
			for _, id := range jobs.FailedJobIDs {
				fmt.Fprintf(stderr, "  -job %d\n", id)
			}
			if jobs.FailedCount > len(jobs.FailedJobIDs) {
				fmt.Fprintf(stderr, "  (showing %d of %d failed jobs)\n", len(jobs.FailedJobIDs), jobs.FailedCount)
			}
		}
	}
	return 1
}
