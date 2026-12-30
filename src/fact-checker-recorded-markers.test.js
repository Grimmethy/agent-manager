'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { extractRecordedPrintMarkers } = require('./fact-checker.js');

// A label written literally before `=$(` in an echo or printf is recorded.
test('echo LABEL=$(...) records the label written before the substitution', () => {
  assert.ok(extractRecordedPrintMarkers('echo DIFF_LINES=$(wc -l x)').has('DIFF_LINES'));
});

// A capital label printed as a whole literal string by console.log in a node -e command is recorded.
test("node -e console.log('LABEL') records the label", () => {
  assert.ok(extractRecordedPrintMarkers("node -e \"console.log('LOAD_OK')\"").has('LOAD_OK'));
});

// A name that only appears in a search command is not recorded.
test('grep LABEL file records nothing', () => {
  assert.deepEqual([...extractRecordedPrintMarkers('grep LOAD_OK file')], []);
});

// A name that only appears inside a substitution is not recorded.
test('echo $(cat NAME) records nothing', () => {
  assert.deepEqual([...extractRecordedPrintMarkers('echo $(cat SECRET_NAME)')], []);
});

// A concatenated console.log argument is not a whole literal label.
test("node -e console.log('LABEL' + x) records nothing", () => {
  assert.deepEqual([...extractRecordedPrintMarkers("node -e \"console.log('LOAD_OK' + x)\"")], []);
});

// A label the program does not print by itself is not recorded, wherever its text stands.
test('a node -e label in a condition, a comment, a block, a search or a file text records nothing', () => {
  for (const command of [
    "node -e \"if (false) console.log('FAKE_OK')\"",
    "node -e \"// console.log('FAKE_OK')\"",
    "node -e \"if (x) { y(); console.log('FAKE_OK'); z(); }\"",
    "node -e \"test('a', () => { y(); console.log('FAKE_OK'); })\"",
    "grep -rn \"console.log('FAKE_OK')\" src; node -e \"1\"",
    "cat > a.js <<'E'\nconsole.log('FAKE_OK')\nE\necho use node -e",
    `git grep -n node -e 'console.log(\"FAKE_OK\")' src`,
    "node -e \"console.log('FAKE_OK')",
  ]) assert.deepEqual([...extractRecordedPrintMarkers(command)], [], command);
});

test('a label printed after another statement, in single quotes or with escaped quotes is recorded', () => {
  for (const command of [
    "node -e \"require('./src/x.js'); console.log('LOAD_OK')\"",
    `cd src && node -e 'const x = f({ a: 1 }); console.log(\"LOAD_OK\");'`,
    'node -e "console.log(\\"LOAD_OK\\")"',
  ]) assert.deepEqual([...extractRecordedPrintMarkers(command)], ['LOAD_OK'], command);
});
