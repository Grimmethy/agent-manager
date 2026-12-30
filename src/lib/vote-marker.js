// Which verdict word a vote reply gives, or null when it gives none clearly. markers[0] is the yes, markers[1] the no.
// Why: the readers took the first word of their own list that appeared anywhere, so "DENY: ... cannot confirm" counted as
// CONFIRM (34 tasks archived on a DENY, counted 2026-12-30) and "I cannot approve this draft." counted as APPROVE.
const NEGATED = /(?:\bnot\b|\bnever\b|\bcannot\b|\bunable to\b|\brefus\w* to\b|n['\u2019]t\b)(?:[\s*_`]+[a-z]+){0,2}[\s*_`]*$/i;

function pickVerdict(text, markers) {
  const words = markers.join('|');
  const named = (word) => markers.find((m) => m.toLowerCase() === String(word).toLowerCase()) || null;
  // 1. A JSON reply answers in its `verdict` field and nowhere else (the explanation beside it may use any word).
  const field = /^\s*(?:```(?:json)?\s*)?\{[\s\S]*?"verdict"\s*:\s*"([^"]*)"/i.exec(text);
  if (field) return named(field[1].trim());
  // 2. Lines that open with a verdict word and a colon (list numbers, markdown marks and "Verdict:" allowed). They must agree.
  const opening = new RegExp(`^[\\s>#*_\`-]*(?:\\d+[.)]\\s*)?(?:(?:final )?(?:verdict|answer)[*_\`]*\\s*:[\\s*_\`]*)?(${words})\\b[*_\`]*\\s*:`, 'gim');
  const opened = new Set([...text.matchAll(opening)].map((m) => named(m[1])));
  if (opened.size) return opened.size === 1 ? [...opened][0] : null;
  // 3. Otherwise exactly one of the words, leaving out the places that deny it ("cannot approve"). Both, or none, is no verdict.
  const used = new Set();
  let yesDenied = false;
  for (const m of text.matchAll(new RegExp(`\\b(${words})`, 'gi'))) {
    if (!NEGATED.test(text.slice(Math.max(0, m.index - 40), m.index))) used.add(named(m[1]));
    else if (named(m[1]) === markers[0]) yesDenied = true;
  }
  if (used.size !== 1) return null;
  const [found] = used;
  // A yes is never read out of a sentence ("I decline to approve"): outside a verdict line or field it must be the reply's first word.
  if (found !== markers[0]) return found;
  if (yesDenied) return null; // "Approved, but ... I cannot approve."
  const tail = `${found}(?:d|ed)?\\b[*_\`]*[ \\t]*(?:[.,;:!\u2013\u2014-]|$)`;
  const label = '(?:final )?(?:verdict|answer)[\\s*_`]*:[\\s*_`]*';
  if (new RegExp(`^[\\s>#*_\`"-]*(?:${label})?${tail}`, 'i').test(text.trim().split('\n')[0])) return found;
  // A line of its own labelled "Verdict:" or "Answer:" counts wherever it stands.
  return new RegExp(`^[ \\t>#*_\`-]*${label}${tail}`, 'im').test(text) ? found : null;
}

// The one classifier every reader uses. `markers` on the function lets the local vote ask the model for these very words.
function voteClassifier(markers, minReasoningChars) {
  const classify = (text) => {
    const marker = pickVerdict(text, markers);
    if (!marker) return null;
    // A bare verdict word with no reasoning is not a vote (2026-08-03: three bare APPROVEs outvoted one reasoned REJECT).
    if (minReasoningChars > 0 && text.replace(new RegExp(`${marker}\\s*:?`, 'i'), '').trim().length < minReasoningChars) return null;
    return marker;
  };
  classify.markers = markers;
  return classify;
}

module.exports = { pickVerdict, voteClassifier };
