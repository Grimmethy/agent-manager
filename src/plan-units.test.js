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

const withCovers = (c1, c2) => `UNITS:
UNIT 1: Add the module
Files: \`src/a.js\`
After: none
${c1 === undefined ? '' : `Covers: ${c1}\n`}Add a.js. Done when: the test passes.
UNIT 2: Wire it in
Files: \`src/b.js\`
After: 1
${c2 === undefined ? '' : `Covers: ${c2}\n`}Call a.js from b.js. Done when: b uses it.
END UNITS
`;

test('a Covers line gives the numbers of the parent acceptance lines the unit meets, none gives an empty list, and the line is not unit text', () => {
  const units = parsePlanUnits(withCovers('3, 1', 'none'));
  assert.deepEqual(units[0].covers, [1, 3], 'sorted, as numbers');
  assert.deepEqual(units[1].covers, []);
  assert.doesNotMatch(units[0].rawText, /Covers/);
  assert.deepEqual(parsePlanUnits(withCovers('2, 2', '2.'))[0].covers, [2], 'repeats collapse');
  assert.deepEqual(parsePlanUnits(withCovers('2, 2', '2.'))[1].covers, [2], 'a trailing full stop is allowed');
});

test('a plan with no Covers line is accepted as before and leaves covers unset', () => {
  const units = parsePlanUnits(withCovers(undefined, undefined));
  assert.equal(units.length, 2);
  assert.equal('covers' in units[0], false);
  assert.equal('covers' in units[1], false);
  assert.deepEqual(parsePlanUnits(withCovers('1', undefined))[1].covers, undefined, 'one unit may carry the line and the other not');
});

test('a Covers line that is not numbers or none makes the block incomplete', () => {
  for (const bad of ['all of them', '0', '1, x', '-1', '1 2']) assert.equal(parsePlanUnits(withCovers(bad, '1')), null, bad);
});
