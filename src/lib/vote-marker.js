// Which verdict word a vote reply gives. Why: the readers took the first word of their own list that appeared anywhere, so
// "DENY: ... cannot confirm" counted as CONFIRM (34 tasks archived on a DENY, counted 2026-12-30) and "REJECT: ... cannot
// approve" counted as APPROVE.
function pickVerdict(text, markers) {
  const words = markers.join('|');
  // A line that opens with a verdict word and a colon (markdown marks allowed) is the answer, whatever is said around it.
  const opening = new RegExp(`^[\\s>#*_\`-]*(${words})\\b[*_\`]*\\s*:`, 'im').exec(text);
  // Otherwise the verdict word the reply uses first.
  const found = opening || new RegExp(`\\b(${words})`, 'i').exec(text);
  return found ? markers.find((m) => m.toLowerCase() === found[1].toLowerCase()) : null;
}

module.exports = { pickVerdict };
