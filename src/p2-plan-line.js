'use strict';

// P-2 for plans: a plan that creates a non-Rust source module must answer P-2 in its
// '## Principles' section. The review rule (src/review-principles.js) is unchanged; this module
// only makes sure the plan carries the answer before review, so a missing line is not a review failure.

const { hasNewNonRustModule } = require('./review-principles.js');
const { sectionRange, stripPrinciplesSection } = require('./plan-principles.js');

// The repo's own language, and the reason sentence built from it.
const REPO_LANGUAGE = 'JavaScript';

const LANGUAGE_BY_EXT = [
  [/\.(?:js|mjs|cjs|jsx)$/i, 'JavaScript'],
  [/\.(?:ts|tsx)$/i, 'TypeScript'],
  [/\.py$/i, 'Python'],
  [/\.(?:sh|bash)$/i, 'shell'],
];

const PATH_RE = /[\w./-]+\.(?:js|mjs|cjs|jsx|ts|tsx|py|sh|bash|rs)\b/g;

// Source file paths named in the plan's steps and targets. The Principles section is ignored.
function plannedSourceFiles(planText) {
  const found = String(stripPrinciplesSection(planText || '')).match(PATH_RE) || [];
  return [...new Set(found)];
}

// The planned files that the review's P-2 rule would count as a new non-Rust module.
function newNonRustModules(planText) {
  return plannedSourceFiles(planText).filter((f) => hasNewNonRustModule('', [f]));
}

function planNeedsP2(planText) {
  return newNonRustModules(planText).length > 0;
}

function languageFor(file) {
  const hit = LANGUAGE_BY_EXT.find(([re]) => re.test(file));
  return hit ? hit[1] : 'the file language';
}

// One 'P-2:' line for the first planned new non-Rust module.
function p2Line(planText) {
  const file = newNonRustModules(planText)[0];
  const lang = languageFor(file);
  return `P-2: ${lang}. This repo and its scorer are ${REPO_LANGUAGE}, so ${file} is written in ${lang}, not Rust.`;
}

// Returns the plan with one P-2 line added to its Principles section, when the plan creates a new
// non-Rust module and the section has no P-2 answer yet. Otherwise returns the plan unchanged.
// A plan with no Principles section is also returned unchanged (nothing is invented).
// Idempotent: a second call on its own output changes nothing.
function ensureP2Line(planText, principles) {
  if (!(principles || []).some((p) => p.id === 'P-2')) return planText;
  if (!planNeedsP2(planText)) return planText;
  const lines = String(planText).split('\n');
  const range = sectionRange(lines);
  if (!range) return planText;
  if (lines.slice(range[0], range[1]).some((l) => /\bP-2\b/.test(l))) return planText;
  lines.splice(range[0] + 1, 0, p2Line(planText));
  return lines.join('\n');
}

module.exports = { planNeedsP2, p2Line, ensureP2Line, plannedSourceFiles };
