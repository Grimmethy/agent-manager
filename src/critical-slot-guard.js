const fs = require('node:fs');
const path = require('node:path');

const LOG_FILENAME = 'critical-slot-changes.log';

// True when running under `node --test` (child runner sets NODE_TEST_CONTEXT;
// the parent process carries --test in execArgv).
function underTestRunner() {
  return Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.includes('--test');
}

// Under the test runner, a missing slot dir is a caller bug: fail at once.
// Outside the test runner this is a no-op.
function assertExplicitSlotDir(dir) {
  if (underTestRunner() && (dir === undefined || dir === null || dir === '')) {
    throw new Error('assertExplicitSlotDir: an explicit slot dir argument is required under node --test');
  }
}

// Appends one JSON line to <dir>/instances/critical-slot-changes.log.
// A failed write is not handled here; it throws to the caller.
function logSlotChange(dir, { pid, prevId, newId, setBy } = {}) {
  assertExplicitSlotDir(dir);
  const file = path.join(dir, 'instances', LOG_FILENAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${JSON.stringify({ at: new Date().toISOString(), pid, prevId, newId, setBy })}\n`,
  );
}

module.exports = { assertExplicitSlotDir, logSlotChange };
