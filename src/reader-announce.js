'use strict';

// A build whose task asks for a second reader is announced when its branch is pushed. The note used to be written only when a verdict was stored as a hold, so a build
// waiting for the verifier's turn, or one the verifier skips, waited with nobody told. What counts as asking, and the note itself, stay in python/dashboard/branch_verdicts.py.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'python', 'dashboard', 'reader_announce.py');

// Never throws: the branch is already pushed, so a note that cannot be written is logged and the apply stands.
function announceReader(task, branch, sha) {
  const text = String((task && task.promptContext && task.promptContext.rawText) || '');
  if (!text || !branch || !sha) return;
  // The writer catches its own errors, logs them to stderr and exits 0, so stderr is read on every run, not only on a failed one.
  const r = spawnSync('python3', ['-B', SCRIPT, branch, sha], { input: text, encoding: 'utf8', timeout: 15000, stdio: ['pipe', 'ignore', 'pipe'] });
  const why = String(r.stderr || '').trim() || (r.error && r.error.message) || (r.status !== 0 && `exit ${r.status}`);
  if (why) console.error(`[apply-task] reader note not announced for ${branch}: ${why}`);
}

module.exports = { announceReader };
