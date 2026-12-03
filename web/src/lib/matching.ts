// What a view says about how its cards match the question. A v1 view
// (contracts/retrieval-v1.md) names the question's function words, such as
// "the" and "what", and counts the matched passages that share any other of
// its words; a v0 view does neither, so nothing is marked for it. The
// ranking is the same in both: nothing is hidden or reordered here.
import type { Card, View } from "./view.ts";

export type MatchState =
  // The inputs hold no passage to rank.
  | "no_passages"
  // No passage shares a word with the question.
  | "no_match"
  // v1: every matched passage shares only function words with it.
  | "common_words_only"
  // v1: no listed card shares another word, but an unlisted passage does.
  | "unlisted_content"
  // Listed cards share other words, or the view is v0.
  | "listed";

export function matchState(view: View): MatchState {
  if (view.index.passages === 0) return "no_passages";
  if (view.ranking.matched === 0) return "no_match";
  const cm = view.ranking.content_matched;
  if (!view.question.function_words || cm === undefined) return "listed";
  if (cm === 0) return "common_words_only";
  if (view.cards.length > 0 && view.cards.every((c) => commonOnly(view, c))) return "unlisted_content";
  return "listed";
}

// commonOnly reports a card of a v1 view whose matched terms are all function
// words.
export function commonOnly(view: View, card: Card): boolean {
  const fw = view.question.function_words;
  return !!fw && card.matched_terms.length > 0 && card.matched_terms.every((t) => fw.includes(t));
}

// sharedCommonWords gives the function words that the listed cards share with
// the question, in the view's order.
export function sharedCommonWords(view: View): string[] {
  const fw = view.question.function_words ?? [];
  const shared = new Set(view.cards.flatMap((c) => c.matched_terms));
  return fw.filter((w) => shared.has(w));
}

// listedCommonWords says which common words the listed cards share: it names
// what the cards hold, not every word of the inputs, since passages past the
// cut at k can share others.
export function listedCommonWords(view: View): string {
  const n = view.cards.length;
  return `${n === 1 ? "the listed card shares" : `the ${n} listed cards share`} ${quoteWords(sharedCommonWords(view))}`;
}

// quoteWords quotes words for a sentence: “the”, “is” and “not”.
export function quoteWords(words: string[]): string {
  const q = words.map((w) => `“${w}”`);
  return q.length <= 1 ? q.join("") : `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
}
