'use strict';

// project-research-runner.js: orchestrates the five-lens project research flow.
//
// This is a thin wrapper that:
//   1. Runs each of the five lenses with the injected web/model seams.
//   2. Validates the combined results with validateLenses.
//   3. Writes lens files, summary.md, proposed.yaml, and grill questions via
//      writeResearchOutputs (src/search/project-research-output.js).
//
// The runner is synchronous in its top-level flow: it runs once per invocation,
// with no timers or polling. All dependencies (webSearch, webFetch, callModel)
// are injected so tests can stub them.

const {
  similarOpenProjects,
  commercialProducts,
  parts,
  safetyAndRegulatory,
  reusableSoftware,
  validateLenses,
} = require('./project-research-lenses.js');

const { writeResearchOutputs } = require('./project-research-output.js');

async function runProjectResearch(opts) {
  const {
    webSearch,
    webFetch,
    callModel,
    masterRepo,
    grillFile,
    skipLenses = [],
  } = opts;

  if (!webSearch || typeof webSearch !== 'function') {
    throw new TypeError('runProjectResearch: webSearch is required');
  }
  if (!webFetch || typeof webFetch !== 'function') {
    throw new TypeError('runProjectResearch: webFetch is required');
  }
  if (!callModel || typeof callModel !== 'function') {
    throw new TypeError('runProjectResearch: callModel is required');
  }
  if (!masterRepo || typeof masterRepo !== 'string') {
    throw new TypeError('runProjectResearch: masterRepo is required');
  }

  const results = {};

  // Run all five lenses in parallel
  const [lens1, lens2, lens3, lens4, lens5] = await Promise.all([
    similarOpenProjects({ callModel, webSearch, webFetch }),
    commercialProducts({ callModel, webSearch, webFetch }),
    parts({ callModel, webSearch, webFetch }),
    safetyAndRegulatory({ callModel, webSearch, webFetch }),
    reusableSoftware({ callModel, webSearch, webFetch }),
  ]);

  // Build markdown with evidence marks and links
  function buildMarkdown(claims) {
    const lines = [];
    for (const c of claims) {
      const evidenceStr = (c.evidence || [])
        .filter((e) => e.value)
        .map((e) => e.value)
        .join(', ');
      const mark = evidenceStr ? '[V]' : '[U]';
      lines.push(`- ${c.claim || ''} ${mark} ${evidenceStr}`);
    }
    return lines.join('\n');
  }

  results[lens1.lens] = {
    status: lens1.skipped ? 'skipped' : 'done',
    markdown: buildMarkdown(lens1.claims),
    candidates: lens1.claims.map((c) => ({
      part: c.claim || '',
      link: c.source || '',
      why: c.license || c.standard || '',
      proposed: c.proposed === true,
      slot: c.slot || '',
    })),
    findings: lens1.claims.map((c) => ({
      text: c.claim || '',
      strong: c.strong === true,
    })),
  };

  results[lens2.lens] = {
    status: lens2.skipped ? 'skipped' : 'done',
    markdown: buildMarkdown(lens2.claims),
    candidates: lens2.claims.map((c) => ({
      part: c.claim || '',
      link: c.source || '',
      why: c.license || '',
      proposed: c.proposed === true,
      slot: c.slot || '',
    })),
    findings: lens2.claims.map((c) => ({
      text: c.claim || '',
      strong: c.strong === true,
    })),
  };

  results[lens3.lens] = {
    status: lens3.skipped ? 'skipped' : 'done',
    markdown: buildMarkdown(lens3.claims),
    candidates: lens3.claims.map((c) => ({
      part: c.partNumber || c.claim || '',
      link: c.source || '',
      why: 'part number found',
      proposed: c.proposed === true,
      slot: c.slot || '',
    })),
    findings: lens3.claims.map((c) => ({
      text: c.claim || '',
      strong: c.strong === true,
    })),
  };

  results[lens4.lens] = {
    status: lens4.skipped ? 'skipped' : 'done',
    markdown: buildMarkdown(lens4.claims),
    candidates: lens4.claims.map((c) => ({
      part: c.standard || c.claim || '',
      link: c.source || '',
      why: 'regulatory requirement',
      proposed: c.proposed === true,
      slot: c.slot || '',
    })),
    findings: lens4.claims.map((c) => ({
      text: c.claim || '',
      strong: c.strong === true,
    })),
  };

  results[lens5.lens] = {
    status: lens5.skipped ? 'skipped' : 'done',
    markdown: buildMarkdown(lens5.claims),
    candidates: lens5.claims.map((c) => ({
      part: c.claim || '',
      link: c.source || '',
      why: c.license || '',
      proposed: c.proposed === true,
      slot: c.slot || '',
    })),
    findings: lens5.claims.map((c) => ({
      text: c.claim || '',
      strong: c.strong === true,
    })),
  };

  // Validate results
  const validation = validateLenses(results);
  if (!validation.valid) {
    throw new Error(`Project research validation failed: ${validation.violations.length} violation(s)`);
  }

  // Write outputs
  const writeOpts = grillFile ? { grillFile } : {};
  const writeResult = writeResearchOutputs(masterRepo, results, writeOpts);

  return {
    status: 'done',
    files: writeResult.files,
    proposed: writeResult.proposed,
    grill: writeResult.grill,
    skipped: [],
  };
}

module.exports = { runProjectResearch };
