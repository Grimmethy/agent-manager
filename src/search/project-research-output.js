'use strict';

// project-research-output.js: writes the five lens files and summary.md under
// <master>/docs/research/, the PROPOSED candidates to <master>/options/proposed.yaml,
// and strong findings as grill questions to a caller-supplied grill record.
// Working tree only: no git operations. The accepted-options registry is never touched.

const fs = require('fs');
const path = require('path');
const { writeAtomicSync } = require('../atomic-write.js');

const LENSES = ['similar-open-projects', 'commercial-products', 'parts', 'safety-regulatory', 'reusable-software'];
const LENS_TITLES = {
  'similar-open-projects': 'Similar open projects',
  'commercial-products': 'Commercial products',
  'parts': 'Parts',
  'safety-regulatory': 'Safety and regulatory',
  'reusable-software': 'Reusable software',
};
const OPTIONS_DIR = 'options';
const PROPOSED_FILE = 'proposed.yaml';
const REQUIRED_PROPOSED = ['slot', 'part', 'why', 'link'];

function validateInputs(masterRepo, results) {
  if (typeof masterRepo !== 'string' || masterRepo.trim() === '') {
    throw new TypeError('writeResearchOutputs: masterRepo must be a non-empty string');
  }
  if (!results || typeof results !== 'object' || Array.isArray(results)) {
    throw new TypeError('writeResearchOutputs: results must be an object keyed by lens name');
  }
  for (const key of Object.keys(results)) {
    if (!LENSES.includes(key)) throw new Error('writeResearchOutputs: unknown lens key: ' + key);
  }
}

function text(v) {
  return v === undefined || v === null ? '' : String(v);
}

function normaliseLens(raw) {
  const r = raw || {};
  return {
    status: typeof r.status === 'string' ? r.status : 'done',
    markdown: typeof r.markdown === 'string' ? r.markdown.trim() : '',
    candidates: Array.isArray(r.candidates) ? r.candidates.filter(c => c && typeof c === 'object') : [],
    findings: Array.isArray(r.findings) ? r.findings.filter(f => f && typeof f === 'object') : [],
  };
}

function renderLens(lens, d) {
  const out = [`# ${LENS_TITLES[lens]}`, '', `status: ${d.status}`, ''];
  if (d.markdown) out.push(d.markdown, '');
  out.push('## Candidates');
  if (d.candidates.length === 0) out.push('- none found');
  for (const c of d.candidates) {
    out.push(`- ${text(c.part)} ${text(c.link)} | why: ${text(c.why)}`.trimEnd());
  }
  out.push('', '## Findings');
  if (d.findings.length === 0) out.push('- none recorded');
  for (const f of d.findings) {
    out.push(`- ${text(f.text)}${f.strong === true ? ' (strong)' : ''}`);
  }
  return out.join('\n') + '\n';
}

function renderSummary(lensData) {
  const out = ['# Research summary', ''];
  for (const lens of LENSES) {
    const d = lensData[lens];
    const strong = d.findings.filter(f => f.strong === true).length;
    out.push(`- ${LENS_TITLES[lens]}: status ${d.status}, ${d.candidates.length} candidate(s), ${strong} strong finding(s)`);
  }
  return out.join('\n') + '\n';
}

function yamlString(v) {
  return JSON.stringify(text(v));
}

function renderProposed(entries) {
  if (entries.length === 0) return 'proposed: []\n';
  const out = ['proposed:'];
  for (const e of entries) {
    out.push(`  - slot: ${yamlString(e.slot)}`);
    out.push(`    part: ${yamlString(e.part)}`);
    out.push(`    why: ${yamlString(e.why)}`);
    out.push(`    link: ${yamlString(e.link)}`);
    if (text(e.price) !== '') out.push(`    price: ${yamlString(e.price)}`);
    if (text(e.weight) !== '') out.push(`    weight: ${yamlString(e.weight)}`);
  }
  return out.join('\n') + '\n';
}

// Appends each question as a '- ' line, skipping lines already present in the record.
function appendGrill(root, grillFile, questions) {
  const target = path.resolve(root, grillFile);
  const optionsDir = path.resolve(root, OPTIONS_DIR);
  if (target === optionsDir || target.startsWith(optionsDir + path.sep)) {
    throw new Error('writeResearchOutputs: grill record may not live under ' + OPTIONS_DIR + '/');
  }
  if (!target.startsWith(root + path.sep)) {
    throw new Error('writeResearchOutputs: grill record must be inside the master repo');
  }
  let existing = '';
  try {
    existing = fs.readFileSync(target, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const seen = new Set(existing.split('\n').map(l => l.trim()));
  const fresh = [];
  for (const q of questions) {
    const line = '- ' + q;
    if (!seen.has(line)) {
      seen.add(line);
      fresh.push(line);
    }
  }
  if (fresh.length === 0) return 0;
  const gap = existing === '' || existing.endsWith('\n') ? '' : '\n';
  writeAtomicSync(target, existing + gap + fresh.join('\n') + '\n');
  return fresh.length;
}

// results: { <lens>: { status, markdown, candidates: [...], findings: [...] } }
// A candidate with proposed === true goes to proposed.yaml (needs slot, part, why, link).
// A finding with strong === true becomes a grill question, but only when opts.grillFile is given.
function writeResearchOutputs(masterRepo, results, opts) {
  validateInputs(masterRepo, results);
  const options = opts || {};
  const root = path.resolve(masterRepo);
  const researchDir = path.join(root, 'docs', 'research');
  const lensData = {};
  const files = [];
  for (const lens of LENSES) {
    lensData[lens] = normaliseLens(results[lens]);
    const file = path.join(researchDir, lens + '.md');
    writeAtomicSync(file, renderLens(lens, lensData[lens]));
    files.push(file);
  }
  const summaryFile = path.join(researchDir, 'summary.md');
  writeAtomicSync(summaryFile, renderSummary(lensData));
  files.push(summaryFile);

  const proposed = [];
  const proposedSkipped = [];
  for (const lens of LENSES) {
    for (const c of lensData[lens].candidates) {
      if (c.proposed !== true) continue;
      const missing = REQUIRED_PROPOSED.filter(k => text(c[k]).trim() === '');
      if (missing.length > 0) {
        proposedSkipped.push({ lens, part: text(c.part), missing });
        continue;
      }
      proposed.push(c);
    }
  }
  const proposedFile = path.join(root, OPTIONS_DIR, PROPOSED_FILE);
  writeAtomicSync(proposedFile, renderProposed(proposed));

  const grill = { appended: 0, skipped: null };
  if (typeof options.grillFile === 'string' && options.grillFile.trim() !== '') {
    const questions = [];
    for (const lens of LENSES) {
      for (const f of lensData[lens].findings) {
        if (f.strong === true && text(f.text).trim() !== '') questions.push(text(f.text).trim());
      }
    }
    grill.appended = appendGrill(root, options.grillFile, questions);
  } else {
    grill.skipped = 'no grill record path supplied; grill questions not written';
  }

  return { files, proposed: { file: proposedFile, count: proposed.length, skipped: proposedSkipped }, grill };
}

module.exports = { writeResearchOutputs, LENSES };
