const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// review-task.js reads its settings when it is loaded: throwaway folders, never the live ones.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-could-not-run-'));
process.env.AGENT_MANAGER_REPO_ROOT = dir;
process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
const { formatExecutedVerificationSection } = require('./review-task.js');
const { summariseExecutedVerification } = require('./review-executed-verification.js');

const NONE_FOUND = /No covering test file could be found/;
const section = (tests) => formatExecutedVerificationSection(summariseExecutedVerification({ status: 'inconclusive', reasons: ['why'], commands: [], tests }));

test('the reviewers are told which covering files ran no test, never that no covering file was found', () => {
  const file = `src/${'deep/'.repeat(30)}test_a.py`;
  const text = section({ ran: [], passed: null, failures: [], couldNotRun: [{ file, runner: 'py', reason: 'no tests ran (unittest)' }, { file: 'src/test_b.py', runner: 'py', reason: 'pytest is not installed for this python' }] });
  assert.doesNotMatch(text, NONE_FOUND);
  assert.match(text, /NO test ran \(2\)/);
  assert.ok(text.includes(`${file} (py): no tests ran (unittest)`), text);
  assert.ok(text.includes('src/test_b.py (py): pytest is not installed for this python'), text);
});

test('with no covering file at all the reviewers are still told so', () => {
  assert.match(section({ ran: [], passed: null, failures: [] }), NONE_FOUND);
});
