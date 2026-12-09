package logbundle

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
)

// Prepare runs Build's line numbering, cleaning, redaction and line
// selection on a log with no run metadata, and returns every line's fate.
// The selection is Build's with the bundle-only limits left out: there is no
// omitted-range limit and no bundle size limit, so the selection at budget is
// final and no smaller budget is tried. budget is in Build's unit, bytes of
// encoded line objects (lineCost), and the 500-line cap applies. Step spans
// are added as Build adds them, within the same budget and line cap.
//
// addStepSpans is given a bundle of 0 bytes, so its size check cannot refuse
// a span for any budget up to 131,000 bytes: the spans it adds cost at most
// the budget, plus a few bytes for the redaction count's digits.
func Prepare(raw []byte, budget int) (*Prepared, error) {
	if budget < 0 {
		return nil, errors.New("the line budget must not be negative")
	}
	sum := sha256.Sum256(raw)
	lg := Log{Obtained: true, Extent: "complete", Bytes: raw, ReceivedBytes: int64(len(raw)), SHA256: hex.EncodeToString(sum[:])}
	_, lines, err := prepareLog(lg, Options{})
	if err != nil {
		return nil, err
	}
	rk := rankLines(lines)
	dec := rk.admit(budget)
	rk.addStepSpans(lines, dec, budget, 0)

	p := &Prepared{LineCount: len(lines), Budget: budget, Redactions: map[string]int{}, Lines: make([]PreparedLine, len(lines))}
	for i, l := range lines {
		pl := PreparedLine{N: int64(i + 1), Selected: dec[i] == included}
		if !pl.Selected {
			pl.Reason = reasonOf[dec[i]]
		}
		if !l.withheld && !l.tooLong {
			text := l.text
			cost := lineCost(pl.N, text)
			pl.Text, pl.Cost = &text, &cost
			for rule, n := range l.counts {
				p.Redactions[rule] += n
			}
		}
		if pl.Selected {
			p.SelectedLines++
		}
		p.Lines[i] = pl
	}
	return p, nil
}

// Prepared is a log after Prepare. Redactions counts the inline replacements
// in every line that has text, by rule; lines withheld whole are the lines
// with reason "redacted".
type Prepared struct {
	LineCount     int            `json:"line_count"`
	Budget        int            `json:"budget"`
	SelectedLines int            `json:"selected_lines"`
	Redactions    map[string]int `json:"redactions"`
	Lines         []PreparedLine `json:"lines"`
}

// PreparedLine is one original line. Text is the cleaned and redacted text,
// absent for a line withheld by redaction or too long. Cost is what the line
// takes of the budget (lineCost), present exactly when Text is. Reason is the
// omission reason a bundle would give a line that is not selected.
type PreparedLine struct {
	N        int64   `json:"n"`
	Selected bool    `json:"selected"`
	Text     *string `json:"text,omitempty"`
	Cost     *int    `json:"cost,omitempty"`
	Reason   string  `json:"reason,omitempty"`
}
