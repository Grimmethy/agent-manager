'use strict';

// Concept status rules (AC-173, rebased 2026-12-10): the stable set, the one membership check (AC-168) and the forward transitions,
// as pure functions of a concept. Persistence and locking stay in concepts.js, which re-exports these names.

const STABLE_CONCEPT_STATUSES = new Set(['shelved', 'shipped']);

// AC-168 (rebased 2026-12-10): one membership check for the stable set, and one guard for the forward mutators
// (research, build tally, shelve, ship), instead of the same load/find/stable test repeated in each.
function isStableConceptStatus(status) {
  return STABLE_CONCEPT_STATUSES.has(status);
}

// research: an 'open' concept becomes 'researched'; any other status is kept.
function nextStatusAfterResearch(concept) {
  return concept.status === 'open' ? 'researched' : concept.status;
}

// a build tally: 'open' or 'researched' becomes 'in-progress'; any other status is kept.
function nextStatusAfterBuildTally(concept) {
  return (concept.status === 'researched' || concept.status === 'open') ? 'in-progress' : concept.status;
}

module.exports = { STABLE_CONCEPT_STATUSES, isStableConceptStatus, nextStatusAfterResearch, nextStatusAfterBuildTally };
