package main

// The no-match evaluation (eval/retrieval/matches.json): questions with and
// without useful evidence in the synthetic inputs, and what the v0 and v1
// views say about each. v1 (retrieve.BuildV1) ranks as v0 does and
// also counts the matched passages that share a word other than a function
// word with the question. Most outcomes follow from which words a question
// shares with the evidence, so this checks that the specified behaviour is
// implemented on questions its author chose; it does not measure a benefit.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"aftergreen/collector/retrieve"
)

const (
	matchesSchema       = "aftergreen.retrieval-eval-matches.v0"
	matchesReportSchema = "aftergreen.retrieval-eval-matches-report.v0"
)

var matchCategories = []string{"outside_common_words", "outside_shared_word", "outside_no_shared_word", "technical", "short_term",
	"vague_answerable", "non_english", "listed_word_evidence", "mixed"}

var matchIDRE = regexp.MustCompile(`^m[0-9]{1,2}$`)

// MatchesAbout states what the report measures.
var MatchesAbout = []string{
	"Synthetic and evaluator-only: questions on the three invented cases, with and without evidence in the files that bears on them. The ranker's author, who also made this change, wrote and labeled them, and reviewed the labels a second time before any result. No independent person has reviewed them.",
	"For each question the evaluator builds the v0 view and the v1 view (contracts/retrieval-v1.md). v1 ranks exactly as v0 does; it also counts the matched passages that share a word other than a function word with the question.",
	"A view's outcome is no_match when no passage matched, common_words_only (v1 only) when every matched passage shares only function words with the question, and listed otherwise. It is right for a question without useful evidence when it is no_match or common_words_only, and for a question with useful evidence when it is listed and a card of the default view (k = 10) hits a relevant span: same input, side and source, and overlapping lines.",
	"Here every outcome follows from which words a question shares with the files, since no question matches more passages than the default view lists. So the counts check that the specified behaviour is implemented on the questions the author chose; they restate that choice of questions and do not measure a benefit for questions people ask.",
}

// MatchesLimits states what it cannot measure.
var MatchesLimits = []string{
	"The questions, labels and categories are the work of the ranker's author, who also made the change. A category holds 1 to 13 questions, so one question moves its counts by 8 to 100 percent.",
	"v1 cannot tell a coincidental shared word from a relevant one (outside_shared_word), and it marks evidence that shares only function words with the question (listed_word_evidence, mixed and vague questions).",
	"The cases are short and clean. Real logs share many more words, common and not, with most questions.",
	"\"on\" and \"if\" occur in no case's indexed text, so a question about a workflow's on: or if: line is not exercised.",
	"The function-word list is English; two German questions are only a sample of other languages.",
}

type matchSet struct {
	Schema        string `json:"schema"`
	About         string `json:"about"`
	Tokenizer     string `json:"tokenizer"`
	FunctionWords string `json:"function_words"`
	// FunctionWordsSHA256 is the SHA-256 of the list the labels were written
	// against: its words in byte order, one per line.
	FunctionWordsSHA256 string            `json:"function_words_sha256"`
	Categories          map[string]string `json:"categories"`
	Questions           []matchQuestion   `json:"questions"`
}

type matchQuestion struct {
	ID       string      `json:"id"`
	Case     string      `json:"case"`
	Category string      `json:"category"`
	Question string      `json:"question"`
	Expected string      `json:"expected"`
	Reason   string      `json:"reason"`
	Relevant []labelSpan `json:"relevant"`
}

type matchEval struct {
	ev   *evaluation
	set  matchSet
	sum  string
	seen map[string]bool
}

// loadMatches reads DIR/matches.json and checks it before anything is
// ranked: its versions, categories and IDs, that each question with useful
// evidence names spans of indexed lines, and that no question is one of
// queries.json's.
func loadMatches(dir string, ev *evaluation) (*matchEval, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "matches.json"))
	if err != nil {
		return nil, errors.New("cannot read matches.json")
	}
	me := &matchEval{ev: ev, seen: map[string]bool{}}
	sum := sha256.Sum256(raw)
	me.sum = hex.EncodeToString(sum[:])
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&me.set) != nil || me.set.Schema != matchesSchema {
		return nil, errors.New("matches.json is not a " + matchesSchema + " label set")
	}
	list := sha256.Sum256([]byte(strings.Join(retrieve.FunctionWordsSorted(), "\n") + "\n"))
	if me.set.Tokenizer != retrieve.Tokenizer || me.set.FunctionWords != retrieve.FunctionWordsList || me.set.FunctionWordsSHA256 != hex.EncodeToString(list[:]) {
		return nil, errors.New("matches.json names another tokenizer or function-word list")
	}
	known := map[string]bool{}
	for _, c := range matchCategories {
		known[c] = true
		if me.set.Categories[c] == "" {
			return nil, fmt.Errorf("matches.json does not define category %s", c)
		}
	}
	if len(me.set.Categories) != len(matchCategories) {
		return nil, errors.New("matches.json defines an unknown category")
	}
	// No question of queries.json, its negative cases included, and no
	// diagnosis name, as a whole phrase.
	evq := map[string]bool{}
	var diagnoses []string
	for _, c := range ev.labels.Cases {
		diagnoses = append(diagnoses, strings.ToLower(c.Diagnosis))
		for _, q := range c.Queries {
			evq[q.Question] = true
		}
	}
	for _, n := range ev.labels.Negatives {
		evq[n.Question] = true
	}
	for _, q := range me.set.Questions {
		if !matchIDRE.MatchString(q.ID) || me.seen[q.ID] || !known[q.Category] || q.Question == "" || q.Reason == "" ||
			(q.Expected != "useful_evidence" && q.Expected != "no_useful_evidence") || evq[q.Question] {
			return nil, fmt.Errorf("matches.json: question %q is malformed", q.ID)
		}
		for _, d := range diagnoses {
			if strings.Contains(strings.ToLower(q.Question), d) {
				return nil, fmt.Errorf("matches.json: %s names a diagnosis", q.ID)
			}
		}
		me.seen[q.ID] = true
		av, ok := ev.avail[q.Case]
		if !ok {
			return nil, fmt.Errorf("matches.json: %s names an unknown case", q.ID)
		}
		if (q.Expected == "useful_evidence") != (len(q.Relevant) > 0) {
			return nil, fmt.Errorf("matches.json: %s's expected outcome and spans disagree", q.ID)
		}
		for _, sp := range q.Relevant {
			if err := checkSpan(av, sp, true); err != nil {
				return nil, fmt.Errorf("matches.json %s: %v", q.ID, err)
			}
		}
	}
	if len(me.set.Questions) == 0 {
		return nil, errors.New("matches.json has no question")
	}
	return me, nil
}

// MatchView is one version's outcome for one question.
type MatchView struct {
	Outcome string `json:"outcome"`
	Right   bool   `json:"right"`
}

type MatchResult struct {
	ID             string    `json:"id"`
	Case           string    `json:"case"`
	Category       string    `json:"category"`
	Expected       string    `json:"expected"`
	Passages       int       `json:"passages"`
	Matched        int       `json:"matched"`
	ContentMatched int       `json:"content_matched"`
	FunctionWords  []string  `json:"function_words"`
	V0             MatchView `json:"v0"`
	V1             MatchView `json:"v1"`
	// The default view (k = 10), the same in both versions: its cards, those
	// whose matched terms are all function words, and of these the ones that
	// hit a relevant span.
	Listed               int `json:"listed"`
	ListedFunctionOnly   int `json:"listed_function_only"`
	RelevantHit          int `json:"relevant_cards"`
	RelevantFunctionOnly int `json:"relevant_cards_function_only"`
	// FirstHitRank is the rank of the first default-view card that hits a
	// relevant span; null when none does, or when there is no relevant span.
	FirstHitRank *int `json:"first_hit_rank"`
	// Cards is the full ranking (k = 50) for check_ranking.py: input, side,
	// source, start, end, score.
	Cards [][]string `json:"cards"`
}

type MatchCategory struct {
	Category  string `json:"category"`
	Questions int    `json:"questions"`
	Useful    int    `json:"useful_evidence"`
	RightV0   int    `json:"right_v0"`
	RightV1   int    `json:"right_v1"`
	// Right in one version only.
	RightOnlyV1 int `json:"right_only_v1"`
	RightOnlyV0 int `json:"right_only_v0"`
}

// LabeledQueries is v1's outcome on queries.json's questions, all of which
// have useful evidence: any common_words_only outcome there is a regression.
type LabeledQueries struct {
	Questions       int      `json:"questions"`
	CommonWordsOnly []string `json:"common_words_only"`
}

type MatchChecks struct {
	Checks
	V1CardsEqualV0 bool `json:"v1_cards_equal_v0"`
}

type MatchesReport struct {
	Schema                    string          `json:"schema"`
	About                     []string        `json:"about"`
	MatchesSHA256             string          `json:"matches_sha256"`
	FunctionWords             string          `json:"function_words"`
	Totals                    MatchCategory   `json:"totals"`
	Categories                []MatchCategory `json:"categories"`
	RelevantCards             int             `json:"relevant_cards"`
	RelevantCardsFunctionOnly int             `json:"relevant_cards_function_only"`
	LabeledQueries            LabeledQueries  `json:"labeled_queries"`
	Questions                 []MatchResult   `json:"questions"`
	Forgeries                 []ForgeryCount  `json:"forgeries"`
	Checks                    MatchChecks     `json:"checks"`
	Limits                    []string        `json:"limits"`
}

func outcome(v *retrieve.View, v1 bool) string {
	switch {
	case v.Ranking.Matched == 0:
		return "no_match"
	case v1 && *v.Ranking.ContentMatched == 0:
		return "common_words_only"
	}
	return "listed"
}

func functionOnly(c retrieve.Card) bool {
	for _, t := range c.MatchedTerms {
		if !retrieve.IsFunctionWord(t) {
			return false
		}
	}
	return true
}

func cardsJSON(cs []retrieve.Card) []byte {
	b, _ := json.Marshal(cs)
	return b
}

func (me *matchEval) report() (*MatchesReport, bool, error) {
	ok := true
	rep := &MatchesReport{Schema: matchesReportSchema, About: MatchesAbout, MatchesSHA256: me.sum, FunctionWords: retrieve.FunctionWordsList,
		Limits: MatchesLimits, LabeledQueries: LabeledQueries{CommonWordsOnly: []string{}},
		Checks: MatchChecks{Checks: Checks{Deterministic: true, ChecksPassed: true, DefaultViewPrefix: true}, V1CardsEqualV0: true}}
	cats := map[string]*MatchCategory{}
	for _, c := range matchCategories {
		cats[c] = &MatchCategory{Category: c}
	}
	forged := map[string]*ForgeryCount{}
	for _, q := range me.set.Questions {
		b0, err := me.ev.buildWith(retrieve.Build, q.Case, q.Question, &rep.Checks.Checks, &ok)
		if err != nil {
			return nil, false, err
		}
		b1, err := me.ev.buildWith(retrieve.BuildV1, q.Case, q.Question, &rep.Checks.Checks, &ok)
		if err != nil {
			return nil, false, err
		}
		v0, v1 := b0.v, b1.v
		if !bytes.Equal(cardsJSON(v0.Cards), cardsJSON(v1.Cards)) || !bytes.Equal(cardsJSON(b0.defView.Cards), cardsJSON(b1.defView.Cards)) ||
			v0.Ranking.Matched != v1.Ranking.Matched || *v1.Ranking.ContentMatched != *b1.defView.Ranking.ContentMatched {
			rep.Checks.V1CardsEqualV0, ok = false, false
		}
		r := MatchResult{ID: q.ID, Case: q.Case, Category: q.Category, Expected: q.Expected, Passages: v1.Index.Passages,
			Matched: v1.Ranking.Matched, ContentMatched: *v1.Ranking.ContentMatched, FunctionWords: *v1.Question.FunctionWords,
			V0: MatchView{Outcome: outcome(v0, false)}, V1: MatchView{Outcome: outcome(v1, true)}, Listed: len(b1.defView.Cards), Cards: [][]string{}}
		// Each version's hit comes from its own default view.
		firstHit := func(cards []retrieve.Card) int {
			for _, c := range cards {
				for _, sp := range q.Relevant {
					if overlaps(c, sp) {
						return c.Rank
					}
				}
			}
			return 0
		}
		first0, first := firstHit(b0.defView.Cards), firstHit(b1.defView.Cards)
		for _, c := range b1.defView.Cards {
			hit := false
			for _, sp := range q.Relevant {
				hit = hit || overlaps(c, sp)
			}
			fo := functionOnly(c)
			if fo {
				r.ListedFunctionOnly++
			}
			if hit {
				r.RelevantHit++
				if fo {
					r.RelevantFunctionOnly++
				}
			}
		}
		r.FirstHitRank = rankOrNull(first)
		for _, c := range v1.Cards {
			r.Cards = append(r.Cards, []string{c.Input, c.Side, c.Source, fmt.Sprint(c.Span.Start), fmt.Sprint(c.Span.End), fmt.Sprintf("%.6f", c.Score)})
		}
		useful := q.Expected == "useful_evidence"
		rightFor := func(o string, hit int) bool {
			if useful {
				return o == "listed" && hit > 0
			}
			return o == "no_match" || o == "common_words_only"
		}
		r.V0.Right, r.V1.Right = rightFor(r.V0.Outcome, first0), rightFor(r.V1.Outcome, first)
		for _, mc := range []*MatchCategory{cats[q.Category], &rep.Totals} {
			mc.Questions++
			if useful {
				mc.Useful++
			}
			if r.V0.Right {
				mc.RightV0++
			}
			if r.V1.Right {
				mc.RightV1++
			}
			if !r.V0.Right && r.V1.Right {
				mc.RightOnlyV1++
			}
			if r.V0.Right && !r.V1.Right {
				mc.RightOnlyV0++
			}
		}
		rep.RelevantCards += r.RelevantHit
		rep.RelevantCardsFunctionOnly += r.RelevantFunctionOnly
		rep.Questions = append(rep.Questions, r)
		f, b, s := me.ev.caseInputs(q.Case)
		if !forgeV1(b1.defRaw, f, b, s, forged) {
			ok = false
		}
	}
	rep.Totals.Category = "all"
	for _, c := range matchCategories {
		if cats[c].Questions > 0 {
			rep.Categories = append(rep.Categories, *cats[c])
		}
	}
	for _, kind := range v1ForgeryKinds {
		if fc := forged[kind]; fc != nil {
			rep.Forgeries = append(rep.Forgeries, *fc)
			if fc.Detected != fc.Attempted {
				ok = false
			}
		}
	}
	for _, c := range me.ev.labels.Cases {
		for _, q := range c.Queries {
			f, b, s := me.ev.caseInputs(c.ID)
			v, _, err := retrieve.BuildV1(f, b, s, q.Question, retrieve.DefaultK)
			if err != nil {
				return nil, false, fmt.Errorf("a question of %s gave no v1 view", c.ID)
			}
			rep.LabeledQueries.Questions++
			if outcome(v, true) == "common_words_only" {
				rep.LabeledQueries.CommonWordsOnly = append(rep.LabeledQueries.CommonWordsOnly, q.ID)
			}
		}
	}
	return rep, ok, nil
}

var v1ForgeryKinds = []string{"content_matched_raised", "content_matched_lowered", "function_words_dropped", "function_words_added", "fifth_statement"}

// forgeV1 alters a v1 view's own members in each of v1ForgeryKinds' ways that
// apply, and counts how many retrieve.Check finds. It returns false when the
// view does not survive a decode and re-encode unchanged.
func forgeV1(raw, f, b, s []byte, counts map[string]*ForgeryCount) bool {
	decode := func() *retrieve.View {
		var v retrieve.View
		if json.Unmarshal(raw, &v) != nil || v.Question.FunctionWords == nil || v.Ranking.ContentMatched == nil {
			return nil
		}
		return &v
	}
	if v := decode(); v == nil {
		return false
	} else if again, err := retrieve.Encode(v); err != nil || !bytes.Equal(again, raw) {
		return false
	}
	for _, kind := range v1ForgeryKinds {
		v := decode()
		cm, fw := *v.Ranking.ContentMatched, *v.Question.FunctionWords
		switch kind {
		case "content_matched_raised":
			n := cm + 1
			v.Ranking.ContentMatched = &n
		case "content_matched_lowered":
			if cm == 0 {
				continue
			}
			n := 0
			v.Ranking.ContentMatched = &n
		case "function_words_dropped":
			if len(fw) == 0 {
				continue
			}
			w := []string{}
			v.Question.FunctionWords = &w
		case "function_words_added":
			if len(fw) == len(v.Question.Tokens) {
				continue
			}
			w := append([]string{}, v.Question.Tokens...)
			v.Question.FunctionWords = &w
		case "fifth_statement":
			v.Statements[4] = "Function words are ignored."
		}
		forged, err := retrieve.Encode(v)
		if err != nil || bytes.Equal(forged, raw) {
			continue
		}
		fc := counts[kind]
		if fc == nil {
			fc = &ForgeryCount{Kind: kind}
			counts[kind] = fc
		}
		fc.Attempted++
		if p := retrieve.Check(forged, f, b, s); len(p) > 0 && p[0].Code == "view_mismatch" {
			fc.Detected++
		}
	}
	return true
}
