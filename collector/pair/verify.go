package pair

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"strconv"
	"strings"

	"aftergreen/collector/markers"
)

// Verify recomputes the result from the two inputs and compares it with
// result (section 8). It returns no problem only when they are equal byte for
// byte.
func Verify(failed, baseline, result []byte) []Problem {
	if len(result) > MaxResultBytes {
		return []Problem{{Code: "result_too_large"}}
	}
	r, err := Compare(failed, baseline)
	var ref *Refusal
	if errors.As(err, &ref) {
		return []Problem{{Code: ref.Code}}
	}
	if err != nil {
		return []Problem{{Code: "result_not_computed"}} // unreachable: Compare fails only by refusing
	}
	want, err := Encode(r)
	if err != nil {
		return []Problem{{Code: "result_not_computed"}} // unreachable
	}
	if bytes.Equal(result, want) {
		return nil
	}
	got, err := decodeOrdered(result)
	if err != nil {
		return []Problem{{Code: "result_invalid"}}
	}
	exp, err := decodeOrdered(want)
	if err != nil {
		return []Problem{{Code: "result_not_computed"}} // unreachable: Encode writes JSON
	}
	if p, differs := firstDifference(exp, got, "", resultType, nil); differs {
		return []Problem{{Code: "result_mismatch", Pointer: p}}
	}
	return []Problem{{Code: "result_not_canonical"}}
}

// node is a JSON value with object members in document order, duplicates
// kept, so that nothing in a result can hide behind a repeated name.
type node struct {
	kind   byte // o(bject), a(rray), s(tring), n(umber), b(oolean), z (null)
	keys   []string
	vals   []*node
	items  []*node
	scalar string
}

// maxDepth is the deepest nesting of containers Verify reads. A result nests
// at most 6.
const maxDepth = 32

func decodeOrdered(raw []byte) (*node, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	n, err := parseNode(dec, 0)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("more than one JSON value")
	}
	return n, nil
}

func parseNode(dec *json.Decoder, depth int) (*node, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch v := tok.(type) {
	case json.Delim:
		if depth == maxDepth {
			return nil, errors.New("nested too deep")
		}
		switch v {
		case '{':
			n := &node{kind: 'o'}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				k, ok := kt.(string)
				if !ok {
					return nil, errors.New("object key is not a string")
				}
				val, err := parseNode(dec, depth+1)
				if err != nil {
					return nil, err
				}
				n.keys, n.vals = append(n.keys, k), append(n.vals, val)
			}
			_, err := dec.Token() // the closing brace
			return n, err
		case '[':
			n := &node{kind: 'a'}
			for dec.More() {
				val, err := parseNode(dec, depth+1)
				if err != nil {
					return nil, err
				}
				n.items = append(n.items, val)
			}
			_, err := dec.Token() // the closing bracket
			return n, err
		}
		return nil, errors.New("unexpected delimiter")
	case string:
		return &node{kind: 's', scalar: v}, nil
	case json.Number:
		return &node{kind: 'n', scalar: v.String()}, nil
	case bool:
		return &node{kind: 'b', scalar: strconv.FormatBool(v)}, nil
	case nil:
		return &node{kind: 'z'}, nil
	}
	return nil, errors.New("unexpected token")
}

// The result schema, read from the Result type, decides which member names
// a pointer may name: only a name the schema defines for that object. Any
// other name in a given result is untrusted text, however it looks, and the
// pointer stops at its object.
var resultType = reflect.TypeOf(Result{})

// keyedBy gives the fixed keys of the result's two objects keyed by name.
var keyedBy = map[string][]string{"error_marker": markers.Names, "omitted_lines": Reasons}

// schemaMembers returns the member names the schema defines for an object of
// type t, each with its value's type: a struct's JSON member names, or keys
// for an object keyed by name. Any other type defines no member.
func schemaMembers(t reflect.Type, keys []string) map[string]reflect.Type {
	out := map[string]reflect.Type{}
	for t != nil && t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch {
	case t == nil:
	case t.Kind() == reflect.Struct:
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if name, _, _ := strings.Cut(f.Tag.Get("json"), ","); name != "" && name != "-" {
				out[name] = f.Type
			}
		}
	case t.Kind() == reflect.Map:
		for _, k := range keys {
			out[k] = t.Elem()
		}
	}
	return out
}

// elementType is the type of an array's elements, or nil.
func elementType(t reflect.Type) reflect.Type {
	for t != nil && t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t != nil && t.Kind() == reflect.Slice {
		return t.Elem()
	}
	return nil
}

// escapeToken escapes a pointer token (RFC 6901).
func escapeToken(name string) string {
	return strings.ReplaceAll(strings.ReplaceAll(name, "~", "~0"), "/", "~1")
}

// firstDifference returns the JSON Pointer of the first member or element,
// in document order, where got differs from want. t is the schema type of
// want, and keys the fixed keys when it is an object keyed by name.
func firstDifference(want, got *node, ptr string, t reflect.Type, keys []string) (string, bool) {
	if want.kind != got.kind {
		return ptr, true
	}
	switch want.kind {
	case 'o':
		known := schemaMembers(t, keys)
		at := func(name string) string {
			if _, ok := known[name]; ok {
				return ptr + "/" + escapeToken(name)
			}
			return ptr // a name the schema does not define here is never echoed
		}
		n := min(len(want.keys), len(got.keys))
		for i := 0; i < n; i++ {
			if want.keys[i] != got.keys[i] {
				return at(got.keys[i]), true
			}
			name := want.keys[i]
			if p, d := firstDifference(want.vals[i], got.vals[i], at(name), known[name], keyedBy[name]); d {
				return p, true
			}
		}
		switch {
		case len(got.keys) > n:
			return at(got.keys[n]), true
		case len(want.keys) > n:
			return at(want.keys[n]), true
		}
	case 'a':
		n := min(len(want.items), len(got.items))
		elem := elementType(t)
		for i := 0; i < n; i++ {
			if p, d := firstDifference(want.items[i], got.items[i], ptr+"/"+strconv.Itoa(i), elem, nil); d {
				return p, true
			}
		}
		if len(want.items) != len(got.items) {
			return ptr + "/" + strconv.Itoa(n), true
		}
	default:
		if want.scalar != got.scalar {
			return ptr, true
		}
	}
	return "", false
}
