package source

// editOp is one step of the edit script (section 4.1): 'm' matches baseline
// line b with failed line f, 'r' removes baseline line b, and 'a' adds failed
// line f. Indexes count from 0; the unused one is -1.
type editOp struct {
	kind byte
	b, f int
}

// editScript is the canonical longest-common-subsequence script of section
// 4.1. Callers keep both sides within maxWorkflowLines, so the table stays
// small.
func editScript(base, failed [][]byte) []editOp {
	n, m := len(base), len(failed)
	ids := map[string]int32{}
	id := func(l []byte) int32 {
		v, ok := ids[string(l)]
		if !ok {
			v = int32(len(ids))
			ids[string(l)] = v
		}
		return v
	}
	a, b := make([]int32, n), make([]int32, m)
	for i, l := range base {
		a[i] = id(l)
	}
	for j, l := range failed {
		b[j] = id(l)
	}
	w := m + 1
	L := make([]int32, (n+1)*w) // L[i*w+j]: the suffixes' common subsequence length
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			switch {
			case a[i] == b[j]:
				L[i*w+j] = L[(i+1)*w+j+1] + 1
			case L[(i+1)*w+j] >= L[i*w+j+1]:
				L[i*w+j] = L[(i+1)*w+j]
			default:
				L[i*w+j] = L[i*w+j+1]
			}
		}
	}
	var ops []editOp
	i, j := 0, 0
	for i < n && j < m {
		switch {
		case a[i] == b[j]:
			ops = append(ops, editOp{'m', i, j})
			i, j = i+1, j+1
		case L[(i+1)*w+j] >= L[i*w+j+1]:
			ops = append(ops, editOp{'r', i, -1})
			i++
		default:
			ops = append(ops, editOp{'a', -1, j})
			j++
		}
	}
	for ; i < n; i++ {
		ops = append(ops, editOp{'r', i, -1})
	}
	for ; j < m; j++ {
		ops = append(ops, editOp{'a', -1, j})
	}
	return ops
}

// hunk is a maximal run of removed and added lines, with their line numbers
// (from 1).
type hunk struct {
	doc            HunkDoc
	removed, added []int
}

func hunksOf(ops []editOp, nb, nf int) []hunk {
	var out []hunk
	i, j := 0, 0 // the next baseline and failed line, from 0
	for k := 0; k < len(ops); {
		if ops[k].kind == 'm' {
			i, j = ops[k].b+1, ops[k].f+1
			k++
			continue
		}
		h := hunk{doc: HunkDoc{Baseline: Range{Start: i + 1}, Failed: Range{Start: j + 1}}}
		for ; k < len(ops) && ops[k].kind != 'm'; k++ {
			if ops[k].kind == 'r' {
				h.removed = append(h.removed, ops[k].b+1)
			} else {
				h.added = append(h.added, ops[k].f+1)
			}
		}
		h.doc.Baseline.Count, h.doc.Failed.Count = len(h.removed), len(h.added)
		if len(h.removed) > 0 {
			h.doc.Baseline.Start = h.removed[0]
			i = h.removed[len(h.removed)-1]
		}
		if len(h.added) > 0 {
			h.doc.Failed.Start = h.added[0]
			j = h.added[len(h.added)-1]
		}
		out = append(out, h)
	}
	return out
}
