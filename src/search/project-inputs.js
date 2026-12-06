'use strict';

// project-inputs.js: assemble the master repo's grill-record inputs for one Research entry.
//
//   readProjectInputs(masterRepo, researchSlug) -> string
//
// Reads three files under <masterRepo>:
//   1. docs/requirements.md
//   2. docs/decisions.md
//   3. features/<researchSlug>/interview.md
//
// Joins them in that order with `== name ==` headings, capped at FEATURE_TEXT_BUDGET_CHARS.
// Throws a clear Error naming the missing path if any input is absent.

const fs = require('node:fs');
const path = require('node:path');
const { FEATURE_TEXT_BUDGET_CHARS } = require('./feature-search.js');

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

function readProjectInputs(masterRepo, researchSlug) {
  const requirementsPath = path.join(masterRepo, 'docs', 'requirements.md');
  const decisionsPath = path.join(masterRepo, 'docs', 'decisions.md');
  const interviewPath = path.join(masterRepo, 'features', researchSlug, 'interview.md');

  const requirements = readIfExists(requirementsPath);
  if (!fs.existsSync(requirementsPath)) {
    throw new Error(`project inputs: missing ${requirementsPath}`);
  }

  const decisions = readIfExists(decisionsPath);
  if (!fs.existsSync(decisionsPath)) {
    throw new Error(`project inputs: missing ${decisionsPath}`);
  }

  const interview = readIfExists(interviewPath);
  if (!fs.existsSync(interviewPath)) {
    throw new Error(`project inputs: missing ${interviewPath}`);
  }

  const parts = [];
  if (requirements.trim()) parts.push(['requirements.md', requirements]);
  if (decisions.trim()) parts.push(['decisions.md', decisions]);
  if (interview.trim()) parts.push(['interview.md', interview]);

  if (!parts.length) {
    throw new Error(`project inputs: ${researchSlug} has no requirements.md, decisions.md or interview.md`);
  }

  return parts.map(([n, t]) => `== ${n} ==\n${t.trim()}`).join('\n\n').slice(0, FEATURE_TEXT_BUDGET_CHARS);
}

module.exports = { readProjectInputs };
