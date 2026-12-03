//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"

	"aftergreen/collector/retrieve"
)

// The page calls aftergreenRetrieve(failed, baseline, supplement, question
// [, schema]), Uint8Arrays: the three inputs, the question's UTF-8 bytes and,
// optionally, the contract version's (aftergreen.retrieval.v0 or v1; four
// arguments mean v0, as before the version argument existed). It returns an
// object holding either view, a Uint8Array of the view's bytes, or refusal,
// the refusal summary as JSON text. Inputs are copied in, so the page's
// buffers are never changed.
func main() {
	js.Global().Set("aftergreenRetrieve", js.FuncOf(call))
	select {}
}

func call(_ js.Value, args []js.Value) (out any) {
	obj := js.Global().Get("Object").New()
	refuse := func(s *retrieve.Summary) any {
		b, err := json.Marshal(s)
		if err != nil {
			b = []byte(`{"outcome":"refused","code":"build_failed"}`)
		}
		obj.Set("refusal", string(b))
		return obj
	}
	failed := retrieve.Refused(&retrieve.Refusal{Code: "build_failed"})
	// A panic here, outside run, would stop the program for good.
	defer func() {
		if recover() != nil {
			out = refuse(failed)
		}
	}()
	u8 := js.Global().Get("Uint8Array")
	if len(args) != 4 && len(args) != 5 {
		return refuse(failed)
	}
	// The version first, copied up to one byte past its bound: anything but
	// the two versions' exact strings is refused before any input is copied,
	// and a v1 request's other refusals come in summary v1.
	schema := retrieve.Schema
	if len(args) == 5 {
		a := args[4]
		if a.Type() != js.TypeObject || !a.InstanceOf(u8) {
			return refuse(failed)
		}
		b := make([]byte, min(a.Get("length").Int(), MaxSchemaBytes+1))
		js.CopyBytesToGo(b, a)
		schema = string(b)
	}
	switch schema {
	case retrieve.Schema:
	case retrieve.SchemaV1:
		failed = retrieve.RefusedV1(&retrieve.Refusal{Code: "build_failed"})
	default:
		return refuse(failed)
	}
	// Each argument is copied up to one byte past its limit, as
	// aftergreen-retrieve reads its files; a longer question is refused as
	// the command refuses it, by its length.
	limits := [4]int{Limits[0], Limits[1], Limits[2], retrieve.MaxQuestionBytes}
	var in [4][]byte
	for i := range in {
		if args[i].Type() != js.TypeObject || !args[i].InstanceOf(u8) {
			return refuse(failed)
		}
		n := min(args[i].Get("length").Int(), limits[i]+1)
		in[i] = make([]byte, n)
		js.CopyBytesToGo(in[i], args[i])
	}
	r := run([3][]byte{in[0], in[1], in[2]}, string(in[3]), schema)
	if r.View != nil {
		v := u8.New(len(r.View))
		js.CopyBytesToJS(v, r.View)
		obj.Set("view", v)
		return obj
	}
	return refuse(r.Refusal)
}
