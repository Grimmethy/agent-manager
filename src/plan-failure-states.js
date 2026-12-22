'use strict';

// Plan failure states → proposed response-map lines.
//
// When a lane writes a plan for a task it carries a "Failure states and responses"
// section. Each entry in that section becomes a proposed response-map line that is
// committed alongside the change. The task's own "Failure states:" line (from its
// Feature Forge item, FF-8) seeds the section when the lane omits it.
//
// Failure state:
//   (1) Plan missing 'Failure states and responses' section when change adds a
//       failure emitter → response: plan flagged as incomplete.
//   (2) Response-map line creation fails → response: change rejected with error.
//   (3) Response-map line commit fails → response: change rolled back with error.
//
// Called from the plan orient stage when a lane writes a plan for a task.

const SECTION_HEADER = 'Failure states and responses';
const FAILURE_STATES_KEY = 'Failure states:';

// Parse the "Failure states and responses" section from plan text.
// Returns an array of { description, response } objects, or [] if the section
// is absent. Throws on malformed entries (missing description or response).
function parseFailureStatesSection(planText) {
  if (typeof planText !== 'string') {
    throw new Error('planText must be a string');
  }

  const lines = planText.split('\n');
  const sectionStart = lines.findIndex((line) => {
    const trimmed = line.trim().toLowerCase();
    // Match the section header with optional markdown heading prefix (## or ###)
    const headerRegex = new RegExp(`^#{1,3}\\s+${SECTION_HEADER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    return headerRegex.test(trimmed) || trimmed === SECTION_HEADER.toLowerCase();
  });

  if (sectionStart === -1) {
    return []; // Section absent, not an error
  }

  // Collect lines until we hit another ## or ### header at the same or higher level
  const sectionLines = [];
  for (let i = sectionStart + 1; i < lines.length; i++) {
    const line = lines[i];
    // Stop at next section header (## or ###)
    if (/^#{1,3}\s+.+/.test(line.trim())) {
      break;
    }
    sectionLines.push(line);
  }

  // Parse individual entries from the section
  const entries = [];
  let currentEntry = null;

  for (const line of sectionLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Check for "Failure states:" key that seeds the section
    if (trimmed.startsWith(FAILURE_STATES_KEY)) {
      const value = trimmed.slice(FAILURE_STATES_KEY.length).trim();
      if (value) {
        entries.push({ description: value, response: 'Document and triage' });
      }
      continue;
    }

    // Parse bullet points as failure state entries
    const bulletMatch = trimmed.match(/^[•·\-]\s*(.*)$/);
    if (bulletMatch) {
      if (currentEntry) {
        entries.push(currentEntry);
      }
      const content = bulletMatch[1].trim();
      // Empty bullet (just "-") is invalid
      if (!content) {
        throw new Error(`Failure state entry ${entries.length + 1} has no description`);
      }
      // Check for arrow notation: "description → response"
      const arrowMatch = content.match(/^(.+?)\s*→\s*(.+)$/);
      if (arrowMatch) {
        currentEntry = { description: arrowMatch[1].trim(), response: arrowMatch[2].trim() };
      } else {
        currentEntry = { description: content, response: '' };
      }
      continue;
    }

    // Continuation line or response field
    if (currentEntry) {
      const responseMatch = trimmed.match(/^Response:\s*(.+)$/i);
      if (responseMatch) {
        currentEntry.response = responseMatch[1].trim();
      } else if (trimmed.startsWith('→') || trimmed.startsWith('->')) {
        currentEntry.response = trimmed.replace(/^→|^->/, '').trim();
      } else if (!currentEntry.response) {
        // Append to description as continuation
        currentEntry.description += ' ' + trimmed;
      }
    }
  }

  if (currentEntry) {
    entries.push(currentEntry);
  }

  // Validate entries
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.description || entry.description.length === 0) {
      throw new Error(`Failure state entry ${i + 1} has no description`);
    }
    if (!entry.response) {
      // Provide a default response if none specified
      entry.response = 'Document and triage';
    }
  }

  return entries;
}

// Convert parsed failure state entries to proposed response-map lines.
// Each entry becomes a line in the response-map format.
function entriesToResponseMapLines(entries, taskId) {
  const lines = [];
  lines.push('# Response Map');
  lines.push('');
  lines.push(`<!-- Auto-generated from plan failure states for task ${taskId} -->`);
  lines.push('');
  lines.push('| Failure State | Proposed Response |');
  lines.push('|---------------|-------------------|');

  for (const entry of entries) {
    lines.push(`| ${entry.description} | ${entry.response} |`);
  }

  lines.push('');
  return lines;
}

// Check if a plan is missing failure states when the change adds a failure emitter.
// Returns an error message if the plan should be flagged, or null if it's OK.
function checkMissingFailureStates(planText, changeAddsFailureEmitter) {
  if (!changeAddsFailureEmitter) {
    return null; // Not adding failure emitters, no requirement
  }

  const entries = parseFailureStatesSection(planText);
  if (entries.length === 0) {
    return 'Plan is missing "Failure states and responses" section for a change that adds failure emitters';
  }

  return null; // Plan has failure states, OK
}

module.exports = {
  parseFailureStatesSection,
  entriesToResponseMapLines,
  checkMissingFailureStates,
  SECTION_HEADER,
  FAILURE_STATES_KEY,
};
