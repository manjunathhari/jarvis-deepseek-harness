// A yes or a no said (or typed) while approval cards wait (docs/approval-cards.md).
//
// Speaking while a card was up used to cancel it: the apps stop the running reply before every
// new message, and the card's tool call died with the reply. Now a card is parked instead: Dan
// answers the other question at once, the card stays on screen, and a yes later runs the action.
//
// Conservative on purpose: only a message that starts with a clear answer counts ("yes",
// "yes, and what's the weather", "no thanks", "the second one, no", "yes to both"); "no idea
// what time it is" or "yesterday's news" do not. Pure rules only: index.ts owns the cards.
// app/ui/card-voice.js carries the same rules for the apps (a test checks that they agree).

export type CardAnswer = 'yes' | 'no'

export interface CardReply {
  /** The answer, or undefined when the message is about something else. */
  answer?: CardAnswer
  /** What follows the answer ("and what's the weather"), to be asked as a request of its own. */
  rest: string
}

const NAME = String.raw`(?:(?:hey\s+)?(?:dan|jarvis)[,\s]+)?`
/** A yes that may be followed by another request: "yes, and what's the weather". */
const YES = String.raw`(?:yes|yeah|yep|yup|approve[ds]?|approved|allow(?:ed)?|accept(?:ed)?|confirm(?:ed)?|go ahead|go for it|do it|do that(?: one)?)`
/** A yes only when it is the whole message: "ok, what time is it" is not a yes to the card. */
const SOFT_YES = String.raw`(?:sure|ok(?:ay)?|alright|all right|go|proceed|fine|yea)`
const NO = String.raw`(?:no|nope|nah|don'?t|do not|deny|denied|reject(?:ed)?|decline[d]?|cancel(?: (?:it|that|this))?|stop(?: (?:it|that))?|never ?mind|abort|not now|leave it)`
/** Words that may follow the answer and still belong to it: "yes please", "yes, do it", "no thanks". */
const TAIL = String.raw`(?:[\s,]+(?:please|thanks|thank you|go ahead|do it|do that(?: one)?|that one|to (?:the|that) card|the card|for (?:that|this|it)|(?:i )?approve|it is fine|that'?s fine|ok(?:ay)?|sure))*`
/** Where the rest begins: punctuation, or "and"/"then"/"also". */
const SEP = String.raw`(?:\s*[.,;:!?—–]+\s*|\s+-+\s+|\s+(?:and|then|also|but)\s+|\s*$)`

const PATTERN = new RegExp(`^\\s*${NAME}(?:(?<yes>${YES})|(?<no>${NO}))${TAIL}${SEP}(?<rest>[\\s\\S]*)$`, 'i')
const SOFT = new RegExp(`^\\s*${NAME}(?:${SOFT_YES})${TAIL}[\\s.!]*$`, 'i')

/** Read a message for a yes or a no to the waiting card. */
export function readCardReply(text: string): CardReply {
  if (SOFT.test(text)) return { answer: 'yes', rest: '' }
  const m = PATTERN.exec(text)
  if (m === null || m.groups === undefined) return { rest: text.trim() }
  const rest = (m.groups.rest ?? '').replace(/^(?:and|then|also|but)\s+/i, '').trim()
  // "no" followed by more words with no separator is not an answer ("no idea", "go home"): the
  // separator pattern already requires punctuation, "and"/"then", or the end of the message.
  return { answer: m.groups.yes !== undefined ? 'yes' : 'no', rest }
}

function what(reason: string): string {
  return reason.trim().replace(/\.$/, '')
}

/** Ends the reply a card belonged to when the user moved on: the card stays on screen. */
export function parkedLine(reason: string): string {
  return `\n\n(Card kept for later: ${what(reason)}. Say yes or no whenever you like.)`
}

/** At the top of each reply while cards wait: Dan names them (shown and spoken). */
export function waitingLine(reasons: readonly string[]): string {
  if (reasons.length === 1) return `(Still waiting for your yes: ${what(reasons[0])}.) `
  return `(${reasons.length} cards are waiting: ${reasons.map((r, i) => `${i + 1}) ${what(r)}`).join('; ')}. Say "yes to the first", "no to the second", or "yes to all".) `
}

/** When a yes or a no does not say which of several cards it is for. */
export function whichLine(reasons: readonly string[]): string {
  return `Which card? ${reasons.map((r, i) => `${i + 1}) ${what(r)}`).join('; ')}. Say "yes to the first", "no to the second", or "yes to all".`
}

/** What Dan is told when the user says yes to a card he raised earlier. */
export function rerunText(toolName: string, reason: string, action?: unknown): string {
  const args = action === undefined ? '' : ` The arguments were: ${JSON.stringify(action)}.`
  return `[A card you raised earlier was answered: the user said yes to "${what(reason)}". Do it now by calling ${toolName} again with the same arguments as before.${args} It is approved: no new card will be shown. Then say in one short line that it is done.]`
}

/** What Dan is told about cards still parked, at the start of a user's request. */
export function parkedNote(reasons: readonly string[]): string {
  return `[Cards waiting for the user's yes (kept for later; do not call those tools again, the relay will tell you when the user answers): ${reasons.map((r, i) => `${i + 1}) ${what(r)}`).join('; ')}]`
}

/** The line added to Dan's reply when a card runs out unanswered. */
export function expiredLine(reason: string, seconds: number): string {
  return `(The card ran out after ${seconds} s without an answer, so it was not done: ${what(reason)}.)`
}

/** Which cards a message names: positions in the list (0 = oldest), or every card. */
export type CardRef = number | 'all'

export interface NamedReply extends CardReply {
  /** The card named ("the second one", "yes to both"), when one was. */
  ref?: CardRef
}

const ORDINAL: Record<string, number> = { first: 1, '1st': 1, one: 1, second: 2, '2nd': 2, two: 2, third: 3, '3rd': 3, three: 3, fourth: 4, '4th': 4, four: 4, fifth: 5, '5th': 5, five: 5 }
const REF = String.raw`(?:the\s+|card\s+|number\s+)?(?<ref>first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|last|latest|newest|oldest|both|all|[1-5])(?:\s+(?:one|card|ones|cards|of them))?`
const ANSWER_WORD = String.raw`(?:yes|yeah|yep|approve|allow|accept|confirm|no|nope|nah|deny|reject|decline)`
/** "the second one, no" */
const REF_FIRST = new RegExp(`^\\s*${NAME}${REF}\\s*[,:;.!-]?\\s+(?<body>[\\s\\S]+)$`, 'i')
/** "no to the second one", "yes, the first one", "yes to both" */
const REF_AFTER = new RegExp(`^\\s*${NAME}(?<ans>${ANSWER_WORD})\\s*,?\\s+(?:(?:to|for)\\s+)?${REF}(?<tail>(?:\\s*[.,;:!?—–]+\\s*|\\s+(?:and|then|also|but)\\s+|\\s*$)[\\s\\S]*)$`, 'i')

function refOf(word: string, count: number): CardRef | undefined {
  const w = word.toLowerCase()
  if (w === 'both' || w === 'all') return 'all'
  if (w === 'last' || w === 'latest' || w === 'newest') return count - 1
  if (w === 'oldest') return 0
  const n = ORDINAL[w] ?? Number(w)
  return Number.isInteger(n) && n >= 1 ? n - 1 : undefined
}

/** Read a message for an answer to one of `count` waiting cards, and which card it names. */
export function readNamedReply(text: string, count: number): NamedReply {
  const after = REF_AFTER.exec(text)
  if (after?.groups !== undefined) {
    const ref = refOf(after.groups.ref, count)
    const reply = readCardReply(`${after.groups.ans}${after.groups.tail}`)
    if (ref !== undefined && reply.answer !== undefined) return { ...reply, ref }
  }
  const first = REF_FIRST.exec(text)
  if (first?.groups !== undefined) {
    const ref = refOf(first.groups.ref, count)
    const reply = readCardReply(first.groups.body)
    if (ref !== undefined && reply.answer !== undefined) return { ...reply, ref }
  }
  return readCardReply(text)
}

/** The cards an answer is for: the one named, every card, or the only one. Undefined: say which. */
export function cardsFor(reply: NamedReply, count: number): number[] | undefined {
  if (reply.ref === 'all') return [...Array(count).keys()]
  if (reply.ref !== undefined) return reply.ref >= 0 && reply.ref < count ? [reply.ref] : undefined
  return count === 1 ? [0] : undefined
}
