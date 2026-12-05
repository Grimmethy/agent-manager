'use strict';

// WANTED point extractor: pulls numbered WANTED points and ACCEPTANCE lines from a task's
// raw text (promptContext.rawText, task.text, or task.title fallback). Used by review-task.js
// to deterministically check whether a draft actually implements what the task asked for.
//
// WANTED points are recognized by patterns like:
//   - "1. <text>" or "1) <text>" at the start of a line
//   - "WANTED:" followed by numbered items
//   - "Points:" followed by numbered items
//   - A numbered list in the task body
//
// ACCEPTANCE lines are recognized by:
//   - "ACCEPTANCE:" or "Acceptance:" at the start of a line
//   - Lines starting with "✓" or "- " after an ACCEPTANCE header
//   - "AC:" abbreviation

// Extract numbered items from a block of text. Returns array of { number, text }.
function extractNumberedItems(text) {
  const items = [];
  const lines = String(text || '').split('\n');
  const numberedRe = /^\s*(\d+)[.)]\s+(.+)/;
  let currentNumber = null;
  let currentText = '';
  
  for (const line of lines) {
    const match = line.match(numberedRe);
    if (match) {
      if (currentNumber !== null) {
        items.push({ number: currentNumber, text: currentText.trim() });
      }
      currentNumber = parseInt(match[1], 10);
      currentText = match[2];
    } else if (currentNumber !== null && line.trim()) {
      // Continuation of previous item
      currentText += ' ' + line.trim();
    } else {
      // Reset if we hit a non-continuation line
      if (currentNumber !== null && currentText.trim()) {
        items.push({ number: currentNumber, text: currentText.trim() });
      }
      currentNumber = null;
      currentText = '';
    }
  }
  if (currentNumber !== null && currentText.trim()) {
    items.push({ number: currentNumber, text: currentText.trim() });
  }
  return items;
}

// Extract ACCEPTANCE lines from text. Returns array of strings.
function extractAcceptanceLines(text) {
  const lines = String(text || '').split('\n');
  const acceptance = [];
  let inAcceptance = false;
  
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(ACCEPTANCE|AC|acceptance criteria)[:\s]/i.test(trimmed)) {
      inAcceptance = true;
      continue;
    }
    if (inAcceptance) {
      if (/^\s*$/.test(trimmed)) {
        inAcceptance = false;
      } else if (/^(✓|-|\*)\s/.test(trimmed) || /^\d+[.)]\s/.test(trimmed)) {
        acceptance.push(trimmed.replace(/^(✓|-|\*)\s/, '').replace(/^\d+[.)]\s/, ''));
      } else if (/^[A-Z]/.test(trimmed) && trimmed.length > 10) {
        // Likely a new section header
        inAcceptance = false;
      } else {
        acceptance.push(trimmed);
      }
    }
  }
  return acceptance;
}

// Main extraction function: pulls WANTED points and ACCEPTANCE lines from a task record.
// Returns { wanted: [{ number, text }], acceptance: [string] }.
function extractWantedPoints(task) {
  const rawText = task.promptContext && task.promptContext.rawText
    ? task.promptContext.rawText
    : (task.text || task.title || '');
  
  const wanted = extractNumberedItems(rawText);
  const acceptance = extractAcceptanceLines(rawText);
  
  return { wanted, acceptance };
}

module.exports = { extractWantedPoints, extractNumberedItems, extractAcceptanceLines };
