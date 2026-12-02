// Command aftergreen-wasm is the retriever compiled to WebAssembly for the
// web prototype (web/), so that a visitor's own question is ranked in the
// browser tab by this same code. Build it with
//
//	GOOS=js GOARCH=wasm go build -trimpath -ldflags=-s -o retrieve.wasm ./cmd/aftergreen-wasm
//
// run is all that the page can ask of it: three inputs and a question in,
// one view or one refusal out. It reads no file, makes no request, prints
// nothing and keeps no state between calls.
package main

import (
	"errors"

	"aftergreen/collector/retrieve"
	"aftergreen/collector/source"
	"aftergreen/contracts/bundle"
)

// Limits are aftergreen-retrieve's: it reads each input one byte past its
// limit, so that a longer file is refused as too large by its validator.
// The page reads at most Limits[i]+1 bytes of each file, main_js.go copies at
// most that many into the module's memory, and run cuts any longer input to
// the same length (bound).
var Limits = [3]int{bundle.MaxInputBytes, bundle.MaxInputBytes, source.MaxArtifactBytes}

type result struct {
	View    []byte            // the view's canonical bytes, as aftergreen-retrieve writes them
	Refusal *retrieve.Summary // or the command's refusal summary: codes and contract field names only
	// A panic was recovered (the refusal is then build_failed). The page is
	// not told; the tests are.
	recovered bool
}

// bound cuts each input to one byte past its limit, as the command reads it.
func bound(in [3][]byte) [3][]byte {
	for i := range in {
		if len(in[i]) > Limits[i]+1 {
			in[i] = in[i][:Limits[i]+1]
		}
	}
	return in
}

func run(in [3][]byte, question string) result {
	return safely(func() result {
		in := bound(in)
		_, raw, err := retrieve.Build(in[0], in[1], in[2], question, retrieve.DefaultK)
		var ref *retrieve.Refusal
		switch {
		case errors.As(err, &ref):
			return result{Refusal: retrieve.Refused(ref)}
		case errors.Is(err, retrieve.ErrTooLarge):
			return result{Refusal: retrieve.Refused(&retrieve.Refusal{Code: "view_too_large"})}
		case err != nil:
			return result{Refusal: retrieve.Refused(&retrieve.Refusal{Code: "build_failed"})}
		}
		return result{View: raw}
	})
}

// safely runs f. A panic would otherwise print a stack trace and stop the
// program; the page gets one fixed refusal instead.
func safely(f func() result) (r result) {
	defer func() {
		if recover() != nil {
			r = result{Refusal: retrieve.Refused(&retrieve.Refusal{Code: "build_failed"}), recovered: true}
		}
	}()
	return f()
}
