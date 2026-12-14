const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parsePlanUnits } = require('./plan-units.js');

const plan = (after2 = '1', end = 'END UNITS') => `1. step
UNITS:
UNIT 1: Add the module
Files: \`src/a.js\`, \`src/a.test.js\`
After: none
Add a.js with a test. Done when: the test passes.
UNIT 2: Wire it in
Files: \`src/b.js\`
After: ${after2}
Call a.js from b.js. Done when: b uses it.
${end}
CRITERIA:
- works
`;

test('units become pieces with files and dependencies', () => {
  const units = parsePlanUnits(plan(), { title: 'Big thing' });
  assert.equal(units.length, 2);
  assert.deepEqual(units[0].files, ['src/a.js', 'src/a.test.js']);
  assert.equal(units[0].after, undefined);
  assert.equal(units[1].after, 0);
  assert.match(units[1].rawText, /^Part of: Big thing\n\nCall a\.js/);
  assert.doesNotMatch(units[1].rawText, /Files:|After:/);
});

test('an unfinished, one-unit, file-less or wrongly-dependent block is ignored', () => {
  assert.equal(parsePlanUnits(plan('1', '')), null, 'truncated');
  assert.equal(parsePlanUnits(plan('2')), null, 'depends on itself');
  assert.equal(parsePlanUnits(plan('7')), null, 'unknown unit');
  assert.equal(parsePlanUnits('UNITS:\nUNIT 1: x\nFiles: `a`\nbody\nEND UNITS\n'), null, 'one unit');
  assert.equal(parsePlanUnits(plan().replace('Files: `src/b.js`\n', '')), null, 'no files');
  assert.equal(parsePlanUnits('1. step only'), null);
});
