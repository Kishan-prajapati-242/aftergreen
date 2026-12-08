//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"
)

// The page calls aftergreenHostedBundle(read, log), two Uint8Arrays: the
// hosted read's JSON (hostedRead in run.go) as UTF-8 and the log's bytes as
// the site's server relayed them. It returns an object holding either
// bundle, a Uint8Array of the bundle's bytes, and summary, the summary as
// JSON text; or refusal, the refusal as JSON text. Inputs are copied in, so
// the page's buffers are never changed.
func main() {
	js.Global().Set("aftergreenHostedBundle", js.FuncOf(call))
	select {}
}

func call(_ js.Value, args []js.Value) (out any) {
	obj := js.Global().Get("Object").New()
	reject := func(r *Refusal) any {
		b, err := json.Marshal(r)
		if err != nil {
			b = []byte(`{"code":"producer_defect","detail":"the producer could not build the bundle"}`)
		}
		obj.Set("refusal", string(b))
		return obj
	}
	defect := &Refusal{Code: RefuseDefect, Detail: "the producer could not build the bundle"}
	// A panic here, outside produce, would stop the program for good.
	defer func() {
		if recover() != nil {
			out = reject(defect)
		}
	}()
	u8 := js.Global().Get("Uint8Array")
	if len(args) != 2 {
		return reject(&Refusal{Code: RefuseRequest, Detail: "two arguments are needed"})
	}
	// Each argument is copied up to one byte past its limit; produce refuses
	// a longer one by its length.
	limits := [2]int{MaxReadBytes, MaxLogBytes}
	var in [2][]byte
	for i := range in {
		if args[i].Type() != js.TypeObject || !args[i].InstanceOf(u8) {
			return reject(&Refusal{Code: RefuseRequest, Detail: "each argument must be a Uint8Array"})
		}
		n := min(args[i].Get("length").Int(), limits[i]+1)
		in[i] = make([]byte, n)
		js.CopyBytesToGo(in[i], args[i])
	}
	r := produce(in[0], in[1])
	if r.Refusal != nil {
		return reject(r.Refusal)
	}
	summary, err := json.Marshal(r.Summary)
	if err != nil {
		return reject(defect)
	}
	b := u8.New(len(r.Bundle))
	js.CopyBytesToJS(b, r.Bundle)
	obj.Set("bundle", b)
	obj.Set("summary", string(summary))
	return obj
}
