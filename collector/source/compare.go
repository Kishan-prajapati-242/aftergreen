package source

import (
	"bytes"
	"sort"
)

// compareWorkflow compares the baseline's workflow b with the failed run's
// f (sections 4.1 and 4.2). reason is the file-level reason they are not
// compared, if any.
func compareWorkflow(b, f *fileText, reason string) any {
	if reason != "" {
		return &NotCompared{"not_compared", reason}
	}
	if len(b.lines) > maxWorkflowLines || len(f.lines) > maxWorkflowLines {
		return &NotCompared{"not_compared", "too_many_lines"}
	}
	hs := hunksOf(editScript(b.lines, f.lines), len(b.lines), len(f.lines))
	sb, sf := scanWorkflow(b.lines), scanWorkflow(f.lines)
	doc := &WorkflowDoc{Status: "compared", SameBytes: bytes.Equal(b.raw, f.raw), Structure: Sides[string]{sf.code, sb.code}, HunksTotal: len(hs),
		Hunks: []HunkDoc{}, Lines: []LineDoc{}, Steps: []StepDoc{}}
	changedB, changedF := map[int]bool{}, map[int]bool{}
	for k, h := range hs {
		for _, n := range h.removed {
			changedB[n] = true
		}
		for _, n := range h.added {
			changedF[n] = true
		}
		if k >= maxHunks {
			continue // lines are listed only for listed hunks
		}
		doc.Hunks = append(doc.Hunks, h.doc)
		for _, n := range h.removed {
			if len(doc.Lines) < maxLines {
				doc.Lines = append(doc.Lines, lineDoc("baseline", b, sb, n))
			}
		}
		for _, n := range h.added {
			if len(doc.Lines) < maxLines {
				doc.Lines = append(doc.Lines, lineDoc("failed", f, sf, n))
			}
		}
	}
	doc.ChangedLines = Sides[int]{len(changedF), len(changedB)}
	steps := append(touchedSteps("failed", f, sf, changedF), touchedSteps("baseline", b, sb, changedB)...)
	doc.StepsTouched = len(steps)
	if len(steps) > maxSteps {
		steps = steps[:maxSteps]
	}
	doc.Steps = append(doc.Steps, steps...)
	return doc
}

func lineDoc(side string, t *fileText, s *wfScan, n int) LineDoc {
	d := LineDoc{Side: side, Line: n, LineSHA256: t.citedSHA(n), Text: t.keptLine(n)}
	if s.code != "recognized" {
		return d
	}
	c := s.ctx[n-1]
	if c.hasJob {
		k := t.keptName(c.job, c.jobLine)
		d.Job = &k
	}
	d.Step = c.step
	if c.hasKey {
		k := t.keptName(c.key, c.keyLine)
		d.Key = &k
	}
	return d
}

// touchedSteps lists one side's steps that have a changed line, by line.
func touchedSteps(side string, t *fileText, s *wfScan, changed map[int]bool) []StepDoc {
	if s.code != "recognized" {
		return nil
	}
	nums := make([]int, 0, len(changed))
	for n := range changed {
		nums = append(nums, n)
	}
	sort.Ints(nums)
	byStep := map[int][]int{} // step index -> changed lines, in order
	for _, n := range nums {
		if i := s.stepAt[n-1]; i >= 0 {
			byStep[i] = append(byStep[i], n)
		}
	}
	var out []StepDoc
	for i, st := range s.steps {
		ch := byStep[i]
		if len(ch) == 0 {
			continue
		}
		all := true
		for _, n := range st.nonNeutral {
			if !changed[n] {
				all = false
				break
			}
		}
		d := StepDoc{Side: side, Job: t.keptName(st.job, st.jobLine), Step: st.n, Start: st.start, End: st.end, Change: "changed", Keys: []Kept{}}
		if all {
			d.Change = map[string]string{"failed": "added", "baseline": "removed"}[side]
		}
		keys := map[string]int{} // key -> the earliest line that names it
		for _, n := range ch {
			if c := s.ctx[n-1]; c.hasKey {
				if at, ok := keys[c.key]; !ok || c.keyLine < at {
					keys[c.key] = c.keyLine
				}
			}
		}
		names := make([]string, 0, len(keys))
		for k := range keys {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			d.Keys = append(d.Keys, t.keptName(k, keys[k]))
		}
		value := func(v string, line int) *Kept {
			if v == "" {
				return nil
			}
			k := t.keptValue(v, line)
			return &k
		}
		d.Name, d.ID, d.Uses = value(st.name, st.nameLine), value(st.id, st.idLine), value(st.uses, st.usesLine)
		out = append(out, d)
	}
	return out
}
