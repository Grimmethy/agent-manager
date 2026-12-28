'use strict';
// isWrittenLabel: a quoted UPPER_CASE label that an added line clearly writes is the diff's own value. A name that is only read, compared, queried or mentioned stays flagged:
// the grounded-values check exists for names a model invents to read.
const test = require('node:test');
const assert = require('node:assert/strict');
const { isWrittenLabel } = require('./fact-check-exemptions.js');
const { checkGroundedValues } = require('./fact-checker.js');

const added = (text) => text.split('\n').map((l) => '+' + l);
const written = (text, file = 'src/a.js') => isWrittenLabel('MADE_UP', [{ file, lines: added(text) }]);

const STAYS_FLAGGED = [
  "fetchJson(url, {\n  outFields: 'MADE_UP',\n});",
  "params = {'outFields': 'MADE_UP'}",
  "params.set('outFields', 'MADE_UP')",
  "  orderByFields: 'MADE_UP',",
  "const FIELD = 'MADE_UP';",
  "const fields = { owner: 'MADE_UP' };",
  "getattr(settings, 'MADE_UP', None)",
  "config('MADE_UP', default='')",
  "row.pop('MADE_UP', None)",
  "setting('MADE_UP')",
  "config.value('MADE_UP')",
  "pick(row, 'MADE_UP')",
  "df.groupby('MADE_UP')",
  "q.filter(status='MADE_UP')",
  "q.filter_by(status='MADE_UP')",
  "stmt.all('MADE_UP')",
  "if s in ('MADE_UP',):",
  "if (matches(s, 'MADE_UP'))",
  "filter((x) => 'MADE_UP' in x)",
  "foo(); // status: 'MADE_UP'",
  "os.getenv('MADE_UP')",
  "getEnv('MADE_UP')",
  "isStatus(x, 'MADE_UP')",
  "row.hasOwnProperty('MADE_UP')",
  "assert.equal(x, 'MADE_UP')",
  "if (x === 'MADE_UP') go()",
  "if (r.status === 'MADE_UP') go()",
  "if (r.status == 'MADE_UP') go()",
  "// remember('MADE_UP')",
  "case 'MADE_UP':",
  "db.find({ status: 'MADE_UP' })",
];
const WRITTEN = [
  "remember('MADE_UP', null);",
  "remember('LEFT', 'MADE_UP')",
  "record('MADE_UP')",
  "issue('MADE_UP')",
  "writeRow(k, 'MADE_UP')",
  "return 'MADE_UP';",
  "    return 'MADE_UP'",
  "err.code = 'MADE_UP';",
  "return { outcome: 'MADE_UP' };",
  "  decision: 'MADE_UP',",
  "throw fail(\"MADE_UP\", `bad`);",
  "throw fail(`x: ${p}`, \"MADE_UP\");",
  "rows.push({ status: 'MADE_UP' })",
];

for (const text of STAYS_FLAGGED) test('stays flagged: ' + JSON.stringify(text), () => assert.equal(written(text), false));
for (const text of WRITTEN) test('is written: ' + JSON.stringify(text), () => assert.equal(written(text), true));

test('a label written in a file that is not production source frees nothing', () => {
  for (const file of ['docs/a.md', 'a.yml', 'b.sh', 'src/conftest.py', 'src/test-helper.js', 'src/__mocks__/a.js', 'src/a.test.js']) assert.equal(written("remember('MADE_UP')", file), false, file);
});

test('only the named label is freed, and bad input frees nothing', () => {
  assert.equal(isWrittenLabel('OTHER_NAME', [{ file: 'src/a.js', lines: added("remember('MADE_UP')") }]), false);
  assert.equal(isWrittenLabel(null, []), false);
  assert.equal(isWrittenLabel('MADE_UP', null), false);
});

test('through checkGroundedValues: written labels pass, an invented map field is flagged', () => {
  const flags = (text) => {
    const lines = added(text);
    const draft = ['=== DIFF ===', 'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', `@@ -1,0 +1,${lines.length} @@`, ...lines].join('\n');
    return checkGroundedValues(draft, 'an unrelated request', null, null, new Set()).filter((f) => f.type === 'ungrounded-field').map((f) => f.detail);
  };
  assert.deepEqual(flags("remember('NOT_MERGE', null);\nremember('LEFT_OUT', null);"), []);
  assert.deepEqual(flags("fetchJson(url, {\n  outFields: 'OWNER_ZQNAME',\n});"), ['OWNER_ZQNAME']);
});
