'use strict';

// The kind of a review rejection, from one closed list (feature "Review rejects carry a category from a closed list", agent-manager, 2026-12-16).
// Why: the yield loop could not tell why 98 first builds stopped at 'review REJECT' (the votes keep only free text), so a model had to read the
// reasons to group them. Each REJECT vote now names one kind and the blocked reason starts with REJECT [category: x]. The category never changes a
// verdict: the votes, the majority and the discounting of withdrawn objections are decided exactly as before.

const CATEGORIES = [
  ['criterion-not-checked', 'an acceptance criterion the draft says it could not check, or did not run'],
  ['claim-contradicts-output', 'the draft claims a result (tests pass, a file changed) that its own test output or diff does not show'],
  ['code-defect', 'the code is wrong: a bug, a broken pattern, a missing case'],
  ['beyond-the-item', 'the draft does more than the item asked, or changes files the task did not name'],
  ['plan-gap', 'the plan or sub-tasks do not cover what the request wanted'],
  ['diff-did-not-apply', 'the diff does not apply, or a file it needs is missing'],
  ['other', 'none of the above'],
].map(([name, meaning]) => ({ name, meaning }));
const NAMES = CATEGORIES.map((c) => c.name);

// The answer schema of a review vote: the shared vote shape plus the category, which is required (an APPROVE vote answers 'other').
const REVIEW_VOTE_FORMAT = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REJECT'] },
    reasoning: { type: 'string' },
    category: { type: 'string', enum: NAMES },
  },
  required: ['verdict', 'reasoning', 'category'],
};

// The prompt lines that ask for the category and say what each one means.
// words: optional list of category names to offer (default: all of them).
function promptLines(words) {
  const offered = Array.isArray(words) ? CATEGORIES.filter((c) => words.includes(c.name)) : CATEGORIES;
  return [
    'When you REJECT, also answer "category" with exactly one of these words (an APPROVE answers "other"):',
    ...offered.map((c) => `  ${c.name}: ${c.meaning}`),
  ];
}

// One vote reply -> { given, category }. given: the reply carried a category field at all. An unknown or missing value is 'other'.
function categoryOfResponse(response) {
  let parsed = null;
  try { parsed = JSON.parse(typeof response === 'string' ? response : ''); } catch (_) { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || !('category' in parsed)) return { given: false, category: 'other' };
  const c = typeof parsed.category === 'string' ? parsed.category.trim().toLowerCase() : '';
  return { given: true, category: NAMES.includes(c) ? c : 'other' };
}

// The REJECT votes -> the category most of them gave (a tie: the first vote's), or '' when no REJECT vote gave a category field.
function categoryOfVotes(votes) {
  const rejects = (Array.isArray(votes) ? votes : []).filter((v) => v && v.verdict === 'REJECT').map((v) => categoryOfResponse(v.response));
  if (!rejects.some((r) => r.given)) return '';
  const counts = new Map();
  for (const r of rejects) counts.set(r.category, (counts.get(r.category) || 0) + 1);
  let best = ''; let bestN = 0;
  for (const r of rejects) { const n = counts.get(r.category); if (n > bestN) { best = r.category; bestN = n; } }
  return best;
}

// The blocked reason with its category in front. No category -> the reason unchanged, so a vote without the field keeps the old text.
function tagReason(reason, category) {
  const text = String(reason || '');
  if (!category) return text;
  return /^REJECT\b/.test(text) ? text.replace(/^REJECT\b/, `REJECT [category: ${category}]`) : `REJECT [category: ${category}] ${text}`;
}

module.exports = { CATEGORIES, NAMES, REVIEW_VOTE_FORMAT, promptLines, categoryOfResponse, categoryOfVotes, tagReason };
