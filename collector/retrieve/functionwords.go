package retrieve

import (
	"sort"
	"strings"
)

// Function words (contract v1, section 3.1, aftergreen.function-words.1): a
// fixed English list of closed word classes. A question token on the list is
// a function word. The list plays no part in passages, tokens, scores or
// ranking; a v1 view only says which of the question's tokens it holds, and
// how many matched passages share any other token with the question. A
// listed word can still be the evidence a question needs, such as "if" of a
// workflow's if: line; its card is then marked, never removed.
// TestFunctionWordsAreTheContracts checks this list against the contract.
const FunctionWordsList = "aftergreen.function-words.1"

var functionWordClasses = []struct{ class, words string }{
	{"determiners", "all an another any both each either every few her his its many more most much my neither no other our several some such that the their these this those your"},
	{"pronouns", "anybody anyone anything everybody everyone everything he hers herself him himself it itself me mine myself nobody none nothing ours ourselves she somebody someone something theirs them themselves they us we you yours yourself yourselves"},
	{"wh-words", "how however what whatever when whenever where wherever which whichever who whoever whom whose why"},
	{"prepositions", "about above across after against along among around at before behind below beneath beside between beyond by despite down during except for from in inside into near of off on onto out outside over since than through throughout till to toward towards under underneath unlike until up upon via with within without"},
	{"conjunctions", "although and as because but if nor once or so though unless whereas whether while yet"},
	{"auxiliary and modal verbs", "am are be been being can cannot could did do does doing had has have having is may might must ought shall should was were will would"},
	{"negation and contraction parts", "ain aren couldn didn doesn don hadn hasn haven isn ll mightn mustn needn not oughtn re shan shouldn ve wasn weren won wouldn"},
	{"pro-forms", "anywhere everywhere here nowhere somewhere there"},
}

var functionWords = func() map[string]bool {
	m := map[string]bool{}
	for _, c := range functionWordClasses {
		for _, w := range strings.Fields(c.words) {
			m[w] = true
		}
	}
	return m
}()

// IsFunctionWord reports whether a token is on the list.
func IsFunctionWord(t string) bool { return functionWords[t] }

// FunctionWordsSorted gives the list's words in byte order, a new slice each
// time.
func FunctionWordsSorted() []string {
	out := make([]string, 0, len(functionWords))
	for w := range functionWords {
		out = append(out, w)
	}
	sort.Strings(out)
	return out
}

// questionFunctionWords gives the tokens of q, which is in byte order, that
// are function words, in the same order. It is never nil, so that an empty
// list is written as [].
func questionFunctionWords(q []string) []string {
	out := []string{}
	for _, t := range q {
		if functionWords[t] {
			out = append(out, t)
		}
	}
	return out
}
