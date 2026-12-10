// A yes or a no said (or typed) while approval cards wait (docs/approval-cards.md).
// The same rules as server/relay/src/card-voice.ts (a relay test checks the two agree).
// The app answers the cards itself, so a file change (which needs this device's own yes)
// can be approved by voice too.
(() => {
  const NAME = String.raw`(?:(?:hey\s+)?(?:dan|jarvis)[,\s]+)?`;
  const YES = String.raw`(?:yes|yeah|yep|yup|approve[ds]?|approved|allow(?:ed)?|accept(?:ed)?|confirm(?:ed)?|go ahead|go for it|do it|do that(?: one)?)`;
  const SOFT_YES = String.raw`(?:sure|ok(?:ay)?|alright|all right|go|proceed|fine|yea)`;
  const NO = String.raw`(?:no|nope|nah|don'?t|do not|deny|denied|reject(?:ed)?|decline[d]?|cancel(?: (?:it|that|this))?|stop(?: (?:it|that))?|never ?mind|abort|not now|leave it)`;
  const TAIL = String.raw`(?:[\s,]+(?:please|thanks|thank you|go ahead|do it|do that(?: one)?|that one|to (?:the|that) card|the card|for (?:that|this|it)|(?:i )?approve|it is fine|that'?s fine|ok(?:ay)?|sure))*`;
  const SEP = String.raw`(?:\s*[.,;:!?—–]+\s*|\s+-+\s+|\s+(?:and|then|also|but)\s+|\s*$)`;
  const PATTERN = new RegExp(`^\\s*${NAME}(?:(?<yes>${YES})|(?<no>${NO}))${TAIL}${SEP}(?<rest>[\\s\\S]*)$`, 'i');
  const SOFT = new RegExp(`^\\s*${NAME}(?:${SOFT_YES})${TAIL}[\\s.!]*$`, 'i');

  function readCardReply(text) {
    if (SOFT.test(text)) return { answer: 'yes', rest: '' };
    const m = PATTERN.exec(text);
    if (m === null || m.groups === undefined) return { rest: text.trim() };
    const rest = (m.groups.rest ?? '').replace(/^(?:and|then|also|but)\s+/i, '').trim();
    return { answer: m.groups.yes !== undefined ? 'yes' : 'no', rest };
  }

  const ORDINAL = { first: 1, '1st': 1, one: 1, second: 2, '2nd': 2, two: 2, third: 3, '3rd': 3, three: 3, fourth: 4, '4th': 4, four: 4, fifth: 5, '5th': 5, five: 5 };
  const REF = String.raw`(?:the\s+|card\s+|number\s+)?(?<ref>first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|last|latest|newest|oldest|both|all|[1-5])(?:\s+(?:one|card|ones|cards|of them))?`;
  const ANSWER_WORD = String.raw`(?:yes|yeah|yep|approve|allow|accept|confirm|no|nope|nah|deny|reject|decline)`;
  const REF_FIRST = new RegExp(`^\\s*${NAME}${REF}\\s*[,:;.!-]?\\s+(?<body>[\\s\\S]+)$`, 'i');
  const REF_AFTER = new RegExp(`^\\s*${NAME}(?<ans>${ANSWER_WORD})\\s*,?\\s+(?:(?:to|for)\\s+)?${REF}(?<tail>(?:\\s*[.,;:!?—–]+\\s*|\\s+(?:and|then|also|but)\\s+|\\s*$)[\\s\\S]*)$`, 'i');

  function refOf(word, count) {
    const w = word.toLowerCase();
    if (w === 'both' || w === 'all') return 'all';
    if (w === 'last' || w === 'latest' || w === 'newest') return count - 1;
    if (w === 'oldest') return 0;
    const n = ORDINAL[w] ?? Number(w);
    return Number.isInteger(n) && n >= 1 ? n - 1 : undefined;
  }

  function readNamedReply(text, count) {
    const after = REF_AFTER.exec(text);
    if (after?.groups !== undefined) {
      const ref = refOf(after.groups.ref, count);
      const reply = readCardReply(`${after.groups.ans}${after.groups.tail}`);
      if (ref !== undefined && reply.answer !== undefined) return { ...reply, ref };
    }
    const first = REF_FIRST.exec(text);
    if (first?.groups !== undefined) {
      const ref = refOf(first.groups.ref, count);
      const reply = readCardReply(first.groups.body);
      if (ref !== undefined && reply.answer !== undefined) return { ...reply, ref };
    }
    return readCardReply(text);
  }

  function cardsFor(reply, count) {
    if (reply.ref === 'all') return [...Array(count).keys()];
    if (reply.ref !== undefined) return reply.ref >= 0 && reply.ref < count ? [reply.ref] : undefined;
    return count === 1 ? [0] : undefined;
  }

  /**
   * The cards on this screen, oldest first: the newest is the big card, older ones (kept for
   * later while the user talked about something else) are listed above it with their own
   * Approve and No. Numbered as the server numbers them, so "the second one, no" means the same.
   */
  function makeCardList({ $, invoke, onChange }) {
    let cards = [];
    const timers = new Map();
    const title = $('approval-title').textContent;
    function render() {
      const top = cards.at(-1);
      $('approval').hidden = !top;
      const more = $('approval-more');
      if (more) more.replaceChildren();
      if (top) {
        $('approval-title').textContent = cards.length > 1 ? `${title} (${cards.length} cards)` : title;
        $('approval-reason').textContent = cards.length > 1 ? `${cards.length}) ${top.reason}` : top.reason;
        // A file change: what this device itself read from the action it will carry out.
        $('approval-action').hidden = !top.card;
        $('approval-action-title').textContent = top.card?.title ?? '';
        $('approval-action-detail').textContent = top.card?.detail ?? '';
        $('approval-action-detail').hidden = !top.card?.detail;
        if (more) {
          more.hidden = cards.length < 2;
          cards.slice(0, -1).forEach((c, i) => {
            const row = document.createElement('div');
            row.className = 'card-more';
            const text = document.createElement('span');
            text.textContent = `${i + 1}) ${c.card?.title ?? c.reason}`;
            const yes = document.createElement('button');
            yes.type = 'button'; yes.className = 'yes'; yes.textContent = 'Approve';
            yes.addEventListener('click', () => answer(c.approvalId, true));
            const no = document.createElement('button');
            no.type = 'button'; no.className = 'no'; no.textContent = 'No';
            no.addEventListener('click', () => answer(c.approvalId, false));
            row.append(text, yes, no);
            more.append(row);
          });
        }
      } else if (more) more.hidden = true;
      onChange(top?.approvalId ?? null);
    }
    function remove(id) {
      clearTimeout(timers.get(id));
      timers.delete(id);
      cards = cards.filter(c => c.approvalId !== id);
      render();
    }
    function add(f) {
      cards = cards.filter(c => c.approvalId !== f.approvalId);
      cards.push(f);
      // Shown again after a reconnect while it is still open; gone when it expires.
      clearTimeout(timers.get(f.approvalId));
      timers.set(f.approvalId, setTimeout(() => remove(f.approvalId), Math.min(Math.max((f.expiresAt ?? 0) - Date.now(), 5_000), 30 * 60_000)));
      render();
    }
    function answer(id, approve) {
      if (!cards.some(c => c.approvalId === id)) return false;
      invoke('answer_approval', { approvalId: id, approve });
      remove(id);
      return true;
    }
    return { add, remove, answer, count: () => cards.length, ids: () => cards.map(c => c.approvalId) };
  }

  window.DanCardVoice = { readCardReply, readNamedReply, cardsFor, makeCardList };
})();
