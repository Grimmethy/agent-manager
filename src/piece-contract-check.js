'use strict';

// Pure contract check: no model call, no I/O, no scheduling. Parses a piece's SHARED CONTRACT
// block into function signatures, then looks for an instruction sentence that tells the
// implementer to use a field/flag/provider/option whose name appears in no signature.

const CONTRACT_HEADING = /^\s*SHARED CONTRACT\b/;
const SIGNATURE = /^\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/;
const INSTRUCTION_VERB = /\b(use|pass|set)\b/i;
const KEYWORD = /\b(field|flag|provider|option)s?\b/i;
// Identifier immediately before a keyword, optionally wrapped in backticks or quotes.
const NOUN_BEFORE_KEYWORD = /[`'"]?([A-Za-z_$][\w$]*)[`'"]?\s+(?:field|flag|provider|option)s?\b/gi;
const STOPWORDS = new Set([
  'the', 'a', 'an', 'this', 'that', 'its', 'each', 'same', 'any', 'one', 'new',
  'string', 'number', 'boolean', 'optional',
]);

function parseSignatures(lines, headingIndex) {
  const signatures = [];
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      if (signatures.length) break;
      continue;
    }
    const m = SIGNATURE.exec(line);
    if (!m) break;
    const args = m[2]
      .split(',')
      .map((a) => a.trim().replace(/^\.\.\./, '').split(/[\s:=]/)[0])
      .filter(Boolean);
    signatures.push({ line: line.trim(), name: m[1], args, lineIndex: i });
  }
  return signatures;
}

function checkPieceContract(pieceRawText) {
  const lines = String(pieceRawText ?? '').split(/\r?\n/);
  const headingIndex = lines.findIndex((l) => CONTRACT_HEADING.test(l));
  if (headingIndex === -1) return null;
  const signatures = parseSignatures(lines, headingIndex);
  if (!signatures.length) return null;

  const contractIdentifiers = new Set();
  const contractLineIndexes = new Set([headingIndex]);
  for (const sig of signatures) {
    contractIdentifiers.add(sig.name.toLowerCase());
    for (const a of sig.args) contractIdentifiers.add(a.toLowerCase());
    contractLineIndexes.add(sig.lineIndex);
  }

  const contractSentence = signatures[0].line;

  // Scan only non-contract lines, split into sentences.
  const sentences = lines
    .map((l, i) => (contractLineIndexes.has(i) ? '' : l))
    .join('\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (!INSTRUCTION_VERB.test(sentence) || !KEYWORD.test(sentence)) continue;
    for (const match of sentence.matchAll(NOUN_BEFORE_KEYWORD)) {
      const noun = match[1];
      if (STOPWORDS.has(noun.toLowerCase())) continue;
      if (!contractIdentifiers.has(noun.toLowerCase())) {
        return { verdict: 'refused', quotes: [contractSentence, sentence] };
      }
    }
  }
  return null;
}

module.exports = { checkPieceContract };
