// Contract v1's function words (contracts/retrieval-v1-function-words.txt,
// aftergreen.function-words.1). The reader requires a v1 view to name as
// function words exactly the question's tokens that are on this list, so a
// file cannot call another word common. view.test.ts checks this copy
// against the contract's text.
export const FUNCTION_WORD_CLASSES: readonly (readonly [string, string])[] = [
  ["determiners", "all an another any both each either every few her his its many more most much my neither no other our several some such that the their these this those your"],
  ["pronouns", "anybody anyone anything everybody everyone everything he hers herself him himself it itself me mine myself nobody none nothing ours ourselves she somebody someone something theirs them themselves they us we you yours yourself yourselves"],
  ["wh-words", "how however what whatever when whenever where wherever which whichever who whoever whom whose why"],
  ["prepositions", "about above across after against along among around at before behind below beneath beside between beyond by despite down during except for from in inside into near of off on onto out outside over since than through throughout till to toward towards under underneath unlike until up upon via with within without"],
  ["conjunctions", "although and as because but if nor once or so though unless whereas whether while yet"],
  ["auxiliary and modal verbs", "am are be been being can cannot could did do does doing had has have having is may might must ought shall should was were will would"],
  ["negation and contraction parts", "ain aren couldn didn doesn don hadn hasn haven isn ll mightn mustn needn not oughtn re shan shouldn ve wasn weren won wouldn"],
  ["pro-forms", "anywhere everywhere here nowhere somewhere there"],
];

export const FUNCTION_WORDS: ReadonlySet<string> = new Set(FUNCTION_WORD_CLASSES.flatMap(([, words]) => words.split(" ")));
