'use strict';

// The CONCEPT-BUILD marker (AC-173, rebased 2026-12-10): the prompt line a concept-tied task gets and the reader of the model's
// self-report, moved out of concepts.js (registry persistence and the status rules stay there and in concept-state.js).
// concepts.js re-exports these three names, so its callers (claude-client.js, local-client.js, local-tool-client.js) are unchanged.

const { extractMarkers, CONCEPT_BUILD_OPTIONS } = require('./marker-extraction.js');

// Self-reported build-vs-borrow tally (Part 4). Same house style as
// side-finding.js's SIDE-FINDING: marker (one-line, lenient, strip-and-continue), but
// gated on the CALLER opting a task into it via conceptId -- unlike side-finding, this
// is not injected into every prompt, only ones a human/assistant explicitly tied to a
// concept (see AGENTS.md's "Concept research" section for why this stays manual for v1).
const CONCEPT_BUILD_INSTRUCTION = (
  'This task is tied to tracked concept work. When you finish, end your response with '
  + 'one line: CONCEPT-BUILD: scratch|adapted | <one-sentence detail> -- "scratch" if you '
  + "wrote this from nothing, \"adapted\" if you drew on a specific researched repo or "
  + 'design option, naming which one in the detail. This is a self-report for an audit '
  + 'chart, not graded -- be honest, not impressive.'
);

function injectConceptBuildInstruction(text) {
  const base = text || '';
  if (base.includes('CONCEPT-BUILD:')) return base;
  return `${base}\n\n${CONCEPT_BUILD_INSTRUCTION}`;
}

// Returns { cleanText, report: {kind, detail} | null }. Lenient: a missing/malformed
// marker just means report is null, never thrown -- the real response must never be
// held hostage by an optional audit tag the model forgot to include.
function extractConceptBuildReport(text) {
  return extractMarkers(text, CONCEPT_BUILD_OPTIONS);
}

module.exports = { CONCEPT_BUILD_INSTRUCTION, injectConceptBuildInstruction, extractConceptBuildReport };
