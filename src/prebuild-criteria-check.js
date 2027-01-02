'use strict';

// Pre-build check for a drafted task: returns the defects that should stop a draft before it is built.
// Pure function: no stored state, no disk, network or model access. No caller exists in this step (step 2 wires it in).
//
// Input shape (assumed; the request did not define it):
//   draft: { text: string }            -- the draft body the build would act on
//   plan:  { text: string }            -- the plan markdown; acceptance criteria are the bullet lines under a
//                                         "CRITERIA:" or "Acceptance criteria" heading; "## Principles" holds the P-4 line
//
// Rules and their limits:
//   whole-suite            -- draft asks to run the whole/full/entire test suite. Phrase match only.
//   live-only              -- draft mentions a browser, localhost, a running server or an http(s) URL and names no
//                             local test runner. Heuristic: a draft that mentions both is not flagged.
//   contradicts-acceptance -- draft negates an acceptance criterion: a "not"/"never" within 40 characters before the
//                             criterion's last three words. Heuristic only; it misses paraphrases and can miss
//                             negations phrased differently. Criteria under three words are not checked.
//   missing-p4             -- plan has no "## Principles" heading or no "P-4:" line.
//   malformed-draft        -- draft or plan is not an object with a text string; returned alone, never thrown.
//
// Each rejection is { category, reason } with a non-empty reason. At most one rejection per category.

const CATEGORIES = [
  ['whole-suite', 'the draft asks to run the whole or full test suite instead of targeted test files'],
  ['live-only', 'the draft verifies only through a browser, a running server or a deployed URL'],
  ['contradicts-acceptance', 'the draft negates an acceptance criterion of the plan'],
  ['missing-p4', 'the plan has no Principles section with a P-4 line'],
  ['malformed-draft', 'the draft or plan input is not a well-formed object'],
].map(([name, meaning]) => ({ name, meaning }));

const WHOLE_SUITE = /\b(whole|full|entire)\s+(test\s+)?suite\b/i;
const LIVE_ONLY_SIGNAL = /\b(browser|localhost|running server|deployed|production url)\b|https?:\/\//i;
const LOCAL_TEST_SIGNAL = /\b(node --test|unit test|unittest|pytest|\.test\.js|\.test\.py)\b/i;
const P4_LINE = /^\s*P-4:/m;
const PRINCIPLES_HEADING = /^##\s+Principles\b/im;
const CRITERIA_HEADING = /^(#+\s*)?(CRITERIA|Acceptance criteria)\b/i;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Bullet lines under a criteria heading, up to the next markdown heading.
function criteriaOf(planText) {
  const out = [];
  let inCriteria = false;
  for (const line of planText.split('\n')) {
    if (CRITERIA_HEADING.test(line.trim())) { inCriteria = true; continue; }
    if (/^#{1,6}\s/.test(line)) { inCriteria = false; continue; }
    const bullet = /^\s*-\s+(.+)$/.exec(line);
    if (inCriteria && bullet) out.push(bullet[1].trim());
  }
  return out;
}

function contradictedCriterion(draftText, criteria) {
  for (const crit of criteria) {
    const words = crit.replace(/\.$/, '').split(/\s+/);
    if (words.length < 3) continue;
    const tail = escapeRegex(words.slice(-3).join(' '));
    const negated = new RegExp(`\\b(not|never)\\b[^.\\n]{0,40}\\b${tail}\\b`, 'i');
    if (negated.test(draftText)) return crit;
  }
  return null;
}

function checkDraftBeforeBuild(draft, plan) {
  if (!isObject(draft) || typeof draft.text !== 'string') {
    return [{ category: 'malformed-draft', reason: 'draft must be an object with a text string' }];
  }
  if (!isObject(plan) || typeof plan.text !== 'string') {
    return [{ category: 'malformed-draft', reason: 'plan must be an object with a text string' }];
  }

  const rejections = [];
  const draftText = draft.text;
  const planText = plan.text;

  if (WHOLE_SUITE.test(draftText)) {
    rejections.push({ category: 'whole-suite', reason: 'draft asks to run the whole test suite; name the covering test files instead' });
  }

  if (LIVE_ONLY_SIGNAL.test(draftText) && !LOCAL_TEST_SIGNAL.test(draftText)) {
    rejections.push({ category: 'live-only', reason: 'draft verifies only through a browser, running server or deployed URL; add a local test file' });
  }

  const contradicted = contradictedCriterion(draftText, criteriaOf(planText));
  if (contradicted) {
    rejections.push({ category: 'contradicts-acceptance', reason: `draft negates the acceptance criterion "${contradicted}"` });
  }

  if (!(PRINCIPLES_HEADING.test(planText) && P4_LINE.test(planText))) {
    rejections.push({ category: 'missing-p4', reason: 'plan has no Principles section with a P-4 line' });
  }

  return rejections;
}

module.exports = { CATEGORIES, checkDraftBeforeBuild };
