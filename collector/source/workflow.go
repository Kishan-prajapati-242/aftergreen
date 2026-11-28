package source

import (
	"regexp"
	"strings"
)

// The workflow structure of section 4.2: read by indentation, without a YAML
// parser. Nothing here interprets the workflow; it only says which job, step
// and key each line belongs to.

type wfContext struct {
	job            string
	step           int // 0 outside steps
	key            string
	hasJob, hasKey bool
	jobLine        int // the line that names the job
	keyLine        int // the line that names the key
}

type wfStep struct {
	job            string
	n, start, end  int
	name, id, uses string
	nameLine       int
	idLine         int
	usesLine       int
	jobLine        int
	p              int   // the key indentation, -1 until known
	nonNeutral     []int // line numbers
}

type wfScan struct {
	code    string
	ctx     []wfContext
	stepAt  []int // the line's step, an index into steps, or -1
	steps   []*wfStep
	neutral []bool
}

var plainKeyRE = regexp.MustCompile(`^([A-Za-z0-9_.-]+):(?:$|[ \t])`)

// keyLine reads a key line's text after its indentation: the key's name and
// the text after its colon.
func keyLine(text string) (name, rest string, ok bool) {
	if m := plainKeyRE.FindStringSubmatch(text); m != nil {
		return m[1], text[len(m[1])+1:], true
	}
	if text == "" || (text[0] != '"' && text[0] != '\'') {
		return "", "", false
	}
	end := strings.IndexByte(text[1:], text[0])
	if end < 0 {
		return "", "", false
	}
	after := text[end+2:]
	if !strings.HasPrefix(after, ":") {
		return "", "", false
	}
	after = after[1:]
	if after != "" && after[0] != ' ' && after[0] != '\t' {
		return "", "", false
	}
	return text[1 : end+1], after, true
}

func emptyValue(rest string) bool {
	t := strings.TrimLeft(rest, " \t")
	return t == "" || t[0] == '#'
}

// inlineValue is a key's inline value (section 4.2), or false when there is
// none.
func inlineValue(rest string) (string, bool) {
	t := strings.TrimLeft(rest, " \t")
	if t == "" || t[0] == '#' || t[0] == '|' || t[0] == '>' {
		return "", false
	}
	if t[0] == '"' || t[0] == '\'' {
		v := t[1:]
		if end := strings.LastIndexByte(v, t[0]); end >= 0 {
			v = v[:end]
		}
		return v, v != ""
	}
	for k := 1; k < len(t); k++ {
		if t[k] == '#' && (t[k-1] == ' ' || t[k-1] == '\t') {
			t = t[:k]
			break
		}
	}
	t = strings.TrimRight(t, " \t")
	return t, t != ""
}

func isDocMarker(text string) bool {
	if !strings.HasPrefix(text, "---") && !strings.HasPrefix(text, "...") {
		return false
	}
	r := text[3:]
	if r == "" {
		return true
	}
	if r[0] != ' ' && r[0] != '\t' {
		return false
	}
	r = strings.TrimLeft(r, " \t")
	return r == "" || r[0] == '#'
}

func (st *wfStep) setValue(name, rest string, line int) {
	v, ok := inlineValue(rest)
	if !ok {
		return
	}
	switch name {
	case "name":
		st.name, st.nameLine = v, line
	case "id":
		st.id, st.idLine = v, line
	case "uses":
		st.uses, st.usesLine = v, line
	}
}

// scanner is the state of one reading.
type scanner struct {
	s        *wfScan
	seen     bool // a non-neutral line was read
	jobsSeen bool
	inJobs   bool
	topKey   string
	topLine  int
	J, K, S  int
	inSteps  bool
	job      string
	jobLine  int
	jobKey   string
	jobKeyAt int // its line, or 0 when the job has no key yet
	stepN    int
	cur      *wfStep
	stepKey  string
	stepAt   int // the step key's line, or 0
}

func scanWorkflow(lines [][]byte) *wfScan {
	sc := &scanner{s: &wfScan{code: "recognized", ctx: make([]wfContext, len(lines)), stepAt: make([]int, len(lines)), neutral: make([]bool, len(lines))}, J: -1, K: -1, S: -1}
	var last wfContext
	lastStep, hasLast := -1, false
	for i, raw := range lines {
		n := i + 1
		line := string(raw)
		rest := strings.TrimLeft(line, " \t")
		if rest == "" || rest[0] == '#' {
			sc.s.neutral[i] = true
			sc.s.stepAt[i] = -1
			if hasLast {
				sc.s.ctx[i], sc.s.stepAt[i] = last, lastStep
			}
			continue
		}
		lead := line[:len(line)-len(rest)]
		if strings.ContainsRune(lead, '\t') {
			return &wfScan{code: "tab_indent"}
		}
		if len(lead) == 0 && isDocMarker(rest) {
			if sc.seen {
				return &wfScan{code: "multiple_documents"}
			}
			sc.s.neutral[i], sc.s.stepAt[i] = true, -1 // a leading marker
			continue
		}
		if !sc.seen && len(lead) > 0 {
			return &wfScan{code: "unrecognized_top_level"} // the first line must be at indentation 0
		}
		sc.seen = true
		c, step, code := sc.read(n, len(lead), rest)
		if code != "" {
			return &wfScan{code: code}
		}
		sc.s.ctx[i], sc.s.stepAt[i] = c, step
		last, lastStep, hasLast = c, step, true
	}
	if !sc.jobsSeen {
		return &wfScan{code: "no_jobs"}
	}
	return sc.s
}

// read places one non-neutral line n with its indentation and text.
func (sc *scanner) read(n, indent int, text string) (wfContext, int, string) {
	if indent == 0 {
		name, rest, ok := keyLine(text)
		if !ok {
			return wfContext{}, -1, "unrecognized_top_level"
		}
		sc.topKey, sc.topLine, sc.inJobs, sc.inSteps = name, n, false, false
		if name == "jobs" {
			if !emptyValue(rest) {
				return wfContext{}, -1, "jobs_not_block"
			}
			sc.inJobs, sc.jobsSeen, sc.J = true, true, -1
		}
		return wfContext{key: name, hasKey: true, keyLine: n}, -1, ""
	}
	if !sc.inJobs {
		return wfContext{key: sc.topKey, hasKey: true, keyLine: sc.topLine}, -1, ""
	}
	if sc.J < 0 {
		sc.J = indent
	}
	if indent < sc.J {
		return wfContext{}, -1, "unrecognized_indentation"
	}
	if indent == sc.J {
		name, _, ok := keyLine(text)
		if !ok {
			return wfContext{}, -1, "unrecognized_job"
		}
		sc.job, sc.jobLine, sc.K, sc.inSteps, sc.jobKeyAt, sc.stepN = name, n, -1, false, 0, 0
		return wfContext{job: name, hasJob: true, jobLine: n}, -1, ""
	}
	if sc.K < 0 {
		sc.K = indent
	}
	jobCtx := wfContext{job: sc.job, hasJob: true, jobLine: sc.jobLine}
	if sc.inSteps {
		item := text == "-" || strings.HasPrefix(text, "- ")
		if sc.S < 0 {
			if !item || indent < sc.K {
				return wfContext{}, -1, "unrecognized_steps"
			}
			sc.S = indent
		}
		switch {
		case indent == sc.S && item:
			sc.stepN++
			st := &wfStep{job: sc.job, n: sc.stepN, start: n, end: n, p: -1, jobLine: sc.jobLine, nonNeutral: []int{n}}
			sc.s.steps = append(sc.s.steps, st)
			sc.cur, sc.stepAt = st, 0
			// An item with nothing but spaces or tabs after its "-" is
			// read as "-" alone: its keys start on the next line.
			if after := strings.TrimLeft(text[1:], " "); strings.TrimLeft(after, " \t") != "" {
				st.p = indent + len(text) - len(after)
				if name, rest, ok := keyLine(after); ok {
					sc.stepKey, sc.stepAt = name, n
					st.setValue(name, rest, n)
				}
			}
			return sc.stepContext(jobCtx), len(sc.s.steps) - 1, ""
		case indent > sc.S:
			st := sc.cur
			if st.p < 0 {
				st.p = indent
			}
			if indent < st.p {
				return wfContext{}, -1, "unrecognized_step"
			}
			if indent == st.p {
				name, rest, ok := keyLine(text)
				if !ok {
					return wfContext{}, -1, "unrecognized_step"
				}
				sc.stepKey, sc.stepAt = name, n
				st.setValue(name, rest, n)
			}
			st.end = n
			st.nonNeutral = append(st.nonNeutral, n)
			return sc.stepContext(jobCtx), len(sc.s.steps) - 1, ""
		case indent < sc.K, indent == sc.K && !item:
			sc.inSteps = false // the block ends; the line is read as a job line
		default:
			return wfContext{}, -1, "unrecognized_steps"
		}
	}
	if indent < sc.K {
		return wfContext{}, -1, "unrecognized_indentation"
	}
	if indent == sc.K {
		name, rest, ok := keyLine(text)
		if !ok {
			return wfContext{}, -1, "unrecognized_job_key"
		}
		sc.jobKey, sc.jobKeyAt = name, n
		if name == "steps" {
			if !emptyValue(rest) {
				return wfContext{}, -1, "steps_not_block"
			}
			sc.inSteps, sc.S = true, -1
		}
	}
	if sc.jobKeyAt > 0 {
		jobCtx.key, jobCtx.hasKey, jobCtx.keyLine = sc.jobKey, true, sc.jobKeyAt
	}
	return jobCtx, -1, ""
}

func (sc *scanner) stepContext(c wfContext) wfContext {
	c.step = sc.stepN
	if sc.stepAt > 0 {
		c.key, c.hasKey, c.keyLine = sc.stepKey, true, sc.stepAt
	}
	return c
}
