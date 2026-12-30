'use strict';

// A build whose task asks for a second reader is announced when its branch is pushed. The note used to be written only when a verdict was stored as a hold, so a build
// waiting for the verifier's turn, or one the verifier skips, waited with nobody told. What counts as asking, and the note itself, stay in python/dashboard/branch_verdicts.py.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'python', 'dashboard', 'reader_announce.py');

// Never throws: the branch is already pushed, so a note that cannot be written is logged and the apply stands.
function announceReader(task, branch, sha) {
  const text = String((task && task.promptContext && task.promptContext.rawText) || '');
  if (!text || !branch || !sha) return;
  try {
    execFileSync('python3', ['-B', SCRIPT, branch, sha], { input: text, timeout: 15000, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (e) {
    console.error(`[apply-task] reader note not announced for ${branch}: ${e.message}`);
  }
}

module.exports = { announceReader };
