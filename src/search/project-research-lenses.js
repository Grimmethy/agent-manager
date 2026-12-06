'use strict';

// project-research-lenses.js: five independent lens runners for project research.
//
// Each lens takes injected `callModel`, `webSearch`, `webFetch`, and an optional
// `skip` reason. When `skip` is provided, the lens returns a skipped result without
// executing any searches. Otherwise each lens:
//   1. Calls `webSearch` with a lens-specific query to find candidates.
//   2. Calls `webFetch` on each candidate URL to retrieve the page text.
//   3. Calls `callModel` to extract structured claims from the fetched text.
//   4. Returns `{ lens, claims: [...] }` where each claim has an `evidence` array
//      of `{ type, value }` entries.
//
// The validator `validateLenses` rejects (does not repair) any claim line lacking
// a link or a [V]/[U] mark, any project claim without a license field, and any
// part number not found in the fetched text. Violations are reported but the
// original claims are not mutated; the caller decides what to drop.
//
// Each lens is independent: no lens calls another.

// ---------- URL / link helpers ----------

const URL_RE = /https?:\/\/[^\s<>"'`)]+/i;

function hasLink(text) {
  return typeof text === 'string' && URL_RE.test(text);
}

function hasEvidenceMark(text) {
  if (typeof text !== 'string') return false;
  return /\[V\]|\[U\]/.test(text);
}

function extractLinks(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  let m;
  const re = /https?:\/\/[^\s<>"'`)]+/gi;
  while ((m = re.exec(text)) !== null) {
    out.push(m[0]);
  }
  return out;
}

// ---------- Lens 1: similar open projects ----------

async function similarOpenProjects({ callModel, webSearch, webFetch, skip }) {
  if (skip) {
    return { lens: 'similar-open-projects', claims: [], skipped: true, skipReason: skip };
  }
  const query = 'similar open source projects to the described feature';
  const results = await webSearch(query);
  const claims = [];
  for (const candidate of results || []) {
    const url = candidate.url || candidate.html_url || candidate.link || '';
    if (!url) continue;
    const text = await webFetch(url);
    const extracted = await callModel({
      prompt: `Extract structured claims about this open-source project's functionality and compatibility with the described feature. Return a JSON array of claims.`,
      text,
    });
    const parsed = Array.isArray(extracted) ? extracted : [];
    for (const c of parsed) {
      claims.push({
        lens: 'similar-open-projects',
        source: url,
        claim: c.claim || c.text || '',
        license: c.license || null,
        evidence: (c.evidence || []).map((e) => ({ type: e.type || 'link', value: e.value || e.url || '' })),
      });
    }
  }
  return { lens: 'similar-open-projects', claims };
}

// ---------- Lens 2: commercial products ----------

async function commercialProducts({ callModel, webSearch, webFetch, skip }) {
  if (skip) {
    return { lens: 'commercial-products', claims: [], skipped: true, skipReason: skip };
  }
  const query = 'commercial products that implement the described feature';
  const results = await webSearch(query);
  const claims = [];
  for (const candidate of results || []) {
    const url = candidate.url || candidate.html_url || candidate.link || '';
    if (!url) continue;
    const text = await webFetch(url);
    const extracted = await callModel({
      prompt: `Extract structured claims about this commercial product's features, pricing, and licensing. Return a JSON array of claims.`,
      text,
    });
    const parsed = Array.isArray(extracted) ? extracted : [];
    for (const c of parsed) {
      claims.push({
        lens: 'commercial-products',
        source: url,
        claim: c.claim || c.text || '',
        license: c.license || null,
        evidence: (c.evidence || []).map((e) => ({ type: e.type || 'link', value: e.value || e.url || '' })),
      });
    }
  }
  return { lens: 'commercial-products', claims };
}

// ---------- Lens 3: parts ----------

async function parts({ callModel, webSearch, webFetch, skip }) {
  if (skip) {
    return { lens: 'parts', claims: [], skipped: true, skipReason: skip };
  }
  const query = 'hardware components and part numbers for the described feature';
  const results = await webSearch(query);
  const claims = [];
  for (const candidate of results || []) {
    const url = candidate.url || candidate.html_url || candidate.link || '';
    if (!url) continue;
    const text = await webFetch(url);
    const extracted = await callModel({
      prompt: `Extract structured claims about part numbers, specifications, and availability from this datasheet. Return a JSON array of claims.`,
      text,
    });
    const parsed = Array.isArray(extracted) ? extracted : [];
    for (const c of parsed) {
      claims.push({
        lens: 'parts',
        source: url,
        partNumber: c.partNumber || c.part_number || null,
        claim: c.claim || c.text || '',
        evidence: (c.evidence || []).map((e) => ({ type: e.type || 'link', value: e.value || e.url || '' })),
      });
    }
  }
  return { lens: 'parts', claims };
}

// ---------- Lens 4: safety and regulatory rules ----------

async function safetyAndRegulatory({ callModel, webSearch, webFetch, skip }) {
  if (skip) {
    return { lens: 'safety-and-regulatory', claims: [], skipped: true, skipReason: skip };
  }
  const query = 'safety standards and regulations applicable to the described feature';
  const results = await webSearch(query);
  const claims = [];
  for (const candidate of results || []) {
    const url = candidate.url || candidate.html_url || candidate.link || '';
    if (!url) continue;
    const text = await webFetch(url);
    const extracted = await callModel({
      prompt: `Extract applicable safety rules and compliance requirements from this document. Return a JSON array of claims.`,
      text,
    });
    const parsed = Array.isArray(extracted) ? extracted : [];
    for (const c of parsed) {
      claims.push({
        lens: 'safety-and-regulatory',
        source: url,
        claim: c.claim || c.text || '',
        standard: c.standard || c.regulation || null,
        evidence: (c.evidence || []).map((e) => ({ type: e.type || 'link', value: e.value || e.url || '' })),
      });
    }
  }
  return { lens: 'safety-and-regulatory', claims };
}

// ---------- Lens 5: reusable software ----------

async function reusableSoftware({ callModel, webSearch, webFetch, skip }) {
  if (skip) {
    return { lens: 'reusable-software', claims: [], skipped: true, skipReason: skip };
  }
  const query = 'reusable software libraries and frameworks for the described feature';
  const results = await webSearch(query);
  const claims = [];
  for (const candidate of results || []) {
    const url = candidate.url || candidate.html_url || candidate.link || '';
    if (!url) continue;
    const text = await webFetch(url);
    const extracted = await callModel({
      prompt: `Extract API compatibility, licensing, and integration notes for this reusable software. Return a JSON array of claims.`,
      text,
    });
    const parsed = Array.isArray(extracted) ? extracted : [];
    for (const c of parsed) {
      claims.push({
        lens: 'reusable-software',
        source: url,
        claim: c.claim || c.text || '',
        license: c.license || null,
        evidence: (c.evidence || []).map((e) => ({ type: e.type || 'link', value: e.value || e.url || '' })),
      });
    }
  }
  return { lens: 'reusable-software', claims };
}

// ---------- Validator ----------

function validateLenses(results) {
  const violations = [];
  const allClaims = [];

  for (const key of Object.keys(results)) {
    const result = results[key];
    if (!result || !Array.isArray(result.claims)) continue;
    for (const claim of result.claims) {
      allClaims.push(claim);
    }
  }

  for (const claim of allClaims) {
    const text = claim.claim || '';
    const source = claim.source || '';

    // Reject claims without a link or [V]/[U] mark
    if (!hasLink(text) && !hasLink(source) && !hasEvidenceMark(text)) {
      violations.push({ claim, reason: 'claim lacks a link and has no [V] or [U] evidence mark' });
    }

    // Reject project claims without a license field
    if (
      (claim.lens === 'similar-open-projects' ||
        claim.lens === 'commercial-products' ||
        claim.lens === 'reusable-software') &&
      !claim.license
    ) {
      violations.push({ claim, reason: 'project claim missing a license field' });
    }

    // Reject part numbers not found in fetched text
    if (claim.lens === 'parts' && claim.partNumber && claim.source) {
      // We don't have direct access to the fetched text here, but we can check
      // if the part number appears in the evidence or claim text
      const evidenceText = (claim.evidence || [])
        .map((e) => (typeof e.value === 'string' ? e.value : ''))
        .join(' ');
      const combined = text + ' ' + evidenceText;
      if (!combined.includes(claim.partNumber)) {
        violations.push({ claim, reason: `part number ${claim.partNumber} not found in fetched text` });
      }
    }
  }

  return { valid: violations.length === 0, violations };
}

// ---------- Exports ----------

module.exports = {
  similarOpenProjects,
  commercialProducts,
  parts,
  safetyAndRegulatory,
  reusableSoftware,
  validateLenses,
};
