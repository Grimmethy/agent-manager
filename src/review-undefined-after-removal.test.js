'use strict';

// Tests for review-undefined-after-removal.js (brain dump #1768). Run: node --test src/review-undefined-after-removal.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { findUndefinedAfterRemoval, removedDeclarations, boundNames, usesOf, stripNonCode, applyHunks, changesFromDiff, changesFromEdits } = require('./review-undefined-after-removal.js');

// The shape of TaxHarvest arch-review-ac-46: a positional destructuring is replaced by a keyed object, and one use survives on a line no edit touched.
const BASE = [
  "const { AGENT_TASK_STATUSES } = require('./agent-task-statuses');",
  'const [STATUS_PENDING, STATUS_DRAFTING] = AGENT_TASK_STATUSES;',
  '',
  'function create(id) {',
  '  return { id, status: STATUS_PENDING };',
  '}',
  '',
  'function claim(prev) {',
  '  if (prev.status && prev.status !== STATUS_PENDING) {',
  '    return STATUS_DRAFTING;',
  '  }',
  '  return null;',
  '}',
  '',
].join('\n');
const read = (map) => (file) => (Object.prototype.hasOwnProperty.call(map, file) ? map[file] : null);
const find = (args, files = { 'src/db.js': BASE }) => findUndefinedAfterRemoval({ readBase: read(files), ...args });
const names = (r) => r.uses.map((u) => u.name);

// ---- destructuring in a loop, parameter or catch head: a rewritten head that still declares the names is no finding ----
const DESTRUCTURING_CASES = [
  ['for-of array', ['function run(todo) {', '  for (const [i, cand] of todo.entries()) {', '    use(cand);', '  }', '}', ''], 'todo.entries()', 'queue.entries()'],
  ['for-in', ['function run(obj) {', '  for (const key in obj) {', '    use(key);', '  }', '}', ''], 'in obj)', 'in other)'],
  ['classic let array', ['function run(pairs) {', '  for (let [lo, hi] = pairs[0]; lo < hi; lo += 1) {', '    use(lo);', '  }', '}', ''], 'pairs[0]', 'pairs[1]'],
  ['var object', ['function run(cfg) {', '  var { host, port } = cfg;', '  return host + port;', '}', ''], '= cfg;', '= settings;'],
  ['let object', ['function run(cfg) {', '  let { host } = cfg;', '  return host;', '}', ''], '= cfg;', '= settings;'],
  ['const array', ['function run(list) {', '  const [first, second] = list;', '  return first + second;', '}', ''], '= list;', '= items;'],
  ['var array', ['function run(list) {', '  var [first, second] = list;', '  return first + second;', '}', ''], '= list;', '= items;'],
  ['for-of let object', ['function run(rows) {', '  for (let { id, name } of rows) {', '    use(id, name);', '  }', '}', ''], 'for (let { id, name } of rows) {', 'for (let { id, name } of list) {'],
  ['for-of var object', ['function run(rows) {', '  for (var { id, name } of rows) {', '    use(id, name);', '  }', '}', ''], 'for (var { id, name } of rows) {', 'for (var { id, name } of list) {'],
  ['for-of let array', ['function run(todo) {', '  for (let [i, cand] of todo.entries()) {', '    use(cand);', '  }', '}', ''], 'for (let [i, cand] of todo.entries()) {', 'for (let [i, cand] of queue.entries()) {'],
  ['for-of var array', ['function run(todo) {', '  for (var [i, cand] of todo.entries()) {', '    use(cand);', '  }', '}', ''], 'for (var [i, cand] of todo.entries()) {', 'for (var [i, cand] of queue.entries()) {'],
  ['function parameter', ['function run({ host, port }) {', '  return host + port;', '}', ''], '{ host, port }', '{ port, host }'],
  ['arrow parameter', ['const run = ([first, second]) => first + second;', ''], '([first, second])', '([second, first])'],
  ['catch', ['function run() {', '  try {', '    go();', '  } catch ({ message }) {', '    log(message);', '  }', '}', ''], 'go();', 'go(1);'],
];
test('a name removed in one function and still a destructured parameter with a default in another is not reported', () => {
  const base = ['function plan(input) {', '  const { overrides, now } = input;', '  return overrides ?? now;', '}', 'function switchBackCarries({ overrides, now = Date.now(), nodePass, retry } = {}) {', '  return overrides;', '}', ''].join('\n');
  const res = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const { overrides, now } = input;', replace: 'const now = input.now;' }] }, { 'src/a.js': base });
  assert.ok(!names(res).includes('overrides'));
});

test('a name removed with no remaining declaration anywhere is still reported', () => {
  const base = ['function plan(input) {', '  const { overrides } = input;', '  return overrides;', '}', ''].join('\n');
  const res = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const { overrides } = input;', replace: 'const other = input;' }] }, { 'src/a.js': base });
  assert.deepEqual(names(res), ['overrides']);
});

for (const [label, lines, f, r] of DESTRUCTURING_CASES) {
  test(`destructuring in a ${label} head: a rewritten head that still declares the names gives no finding`, () => {
    const res = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: f, replace: r }] }, { 'src/a.js': lines.join('\n') });
    assert.deepEqual(res.uses, []);
  });
}

test('a removed const [first, second] whose first is still used on an unchanged line is reported', () => {
  const base = ['function run(list) {', '  const [first, second] = list;', '  return second;', '}', 'function other() {', '  return first;', '}', ''].join('\n');
  const res = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const [first, second] = list;', replace: 'const second = list[1];' }] }, { 'src/a.js': base });
  assert.deepEqual(names(res), ['first']);
});

test('a removed let { host } whose host is still used is reported', () => {
  const base = ['function run(cfg) {', '  let { host } = cfg;', '  return host;', '}', ''].join('\n');
  const res = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'let { host } = cfg;', replace: 'const port = cfg.port;' }] }, { 'src/a.js': base });
  assert.deepEqual(names(res), ['host']);
});

const INCIDENT_EDITS = [
  { mode: 'edit', file: 'src/db.js', find: "const { AGENT_TASK_STATUSES } = require('./agent-task-statuses');\nconst [STATUS_PENDING, STATUS_DRAFTING] = AGENT_TASK_STATUSES;", replace: "const { STATUS } = require('./agent-task-statuses');" },
  { mode: 'edit', file: 'src/db.js', find: 'status: STATUS_PENDING };', replace: 'status: STATUS.pending };' },
  { mode: 'edit', file: 'src/db.js', find: 'return STATUS_DRAFTING;', replace: 'return STATUS.drafting;' },
];

test('the incident as an edit array: the use on a line no edit touched is reported with its identifier and line number', () => {
  const r = find({ edits: INCIDENT_EDITS });
  assert.deepEqual(names(r), ['STATUS_PENDING']);
  assert.equal(r.uses[0].file, 'src/db.js');
  assert.equal(r.uses[0].lines.length, 1);
  assert.equal(r.uses[0].lines[0].line, 8);                       // BASE line 9; the post-change file is one line shorter (two lines became one) -> line 8 of the new file
  assert.match(r.uses[0].lines[0].text, /prev\.status !== STATUS_PENDING/);
  assert.equal(r.unknown, 0);
});

test('the same incident as a unified diff gives the same answer', () => {
  const diff = [
    'diff --git a/src/db.js b/src/db.js', '--- a/src/db.js', '+++ b/src/db.js', '@@ -1,6 +1,5 @@',
    "-const { AGENT_TASK_STATUSES } = require('./agent-task-statuses');", '-const [STATUS_PENDING, STATUS_DRAFTING] = AGENT_TASK_STATUSES;', "+const { STATUS } = require('./agent-task-statuses');", ' ', ' function create(id) {',
    '-  return { id, status: STATUS_PENDING };', '+  return { id, status: STATUS.pending };', ' }', '',
    '@@ -8,4 +7,4 @@', ' function claim(prev) {', '   if (prev.status && prev.status !== STATUS_PENDING) {', '-    return STATUS_DRAFTING;', '+    return STATUS.drafting;', '   }', '',
  ].join('\n');
  const r = find({ rawDiff: diff });
  assert.deepEqual(names(r), ['STATUS_PENDING']);
  assert.equal(r.uses[0].lines[0].line, 8);
});

test('a complete rename leaves nothing behind', () => {
  const edits = [...INCIDENT_EDITS, { mode: 'edit', file: 'src/db.js', find: 'prev.status !== STATUS_PENDING', replace: 'prev.status !== STATUS.pending' }];
  const r = find({ edits });
  assert.deepEqual(r.uses, []);
  assert.equal(r.considered, 3);                                   // AGENT_TASK_STATUSES, STATUS_PENDING, STATUS_DRAFTING lose their declaration; none is used any more
});

test('a declaration moved to another file of the same change is not reported (browser-global scripts keep calling it)', () => {
  const files = { 'static/a.js': 'function renderRow(r) { return r; }\nrenderRow(1);\n' };
  const edits = [
    { mode: 'edit', file: 'static/a.js', find: 'function renderRow(r) { return r; }\n', replace: '' },
    { mode: 'create', file: 'static/b.js', content: 'function renderRow(r) { return r; }\n' },
  ];
  assert.deepEqual(find({ edits }, files).uses, []);                // declared again by text the change adds elsewhere: a move, not a removal
  assert.deepEqual(names(find({ edits: [edits[0]] }, files)), ['renderRow']);   // the same removal with no new declaration anywhere is reported
  const inFile = [{ mode: 'edit', file: 'src/db.js', find: 'const [STATUS_PENDING, STATUS_DRAFTING] = AGENT_TASK_STATUSES;', replace: "const { STATUS_PENDING, STATUS_DRAFTING } = require('./statuses');" }];
  assert.deepEqual(find({ edits: inFile }).uses, []);               // re-declared by the replacement in the same file
});

test('a name the file still declares somewhere (an inner scope or a parameter) is skipped', () => {
  const base = 'const total = 1;\nfunction f(items) {\n  return items.map((total) => total + 1);\n}\nconsole.log(total);\n';
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const total = 1;\n', replace: '' }] }, { 'src/a.js': base });
  assert.deepEqual(r.uses, []);                                     // `total` is also an arrow parameter in the file: ambiguous scope, never reported
  const base2 = 'const total = 1;\nfunction g() { return total; }\n';
  assert.deepEqual(names(find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const total = 1;\n', replace: '' }] }, { 'src/a.js': base2 })), ['total']);
});

test('mentions in comments and strings, member accesses and object keys are not uses', () => {
  const base = "const label = 'x';\n// label is documented here\nconst msg = 'the label is red';\nconst o = { label: 1 };\nconst p = other.label;\nconst q = `${label}`;\n";
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: "const label = 'x';\n", replace: '' }] }, { 'src/a.js': base });
  assert.deepEqual(r.uses.map((u) => u.lines.map((l) => l.line)), [[5]]);        // only the template-literal expression `${label}` is real code (post-change line 5)
  const none = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: "const label = 'x';\n", replace: '' }] }, { 'src/a.js': "const label = 'x';\n// label\nconst m = 'label';\nconst o = { label: 1 };\nconst p = other.label;\n" });
  assert.deepEqual(none.uses, []);
});

test('a spread of the removed name is a use', () => {
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const base = {};\n', replace: '' }] }, { 'src/a.js': 'const base = {};\nconst merged = { ...base, a: 1 };\n' });
  assert.deepEqual(names(r), ['base']);
});

test('globals are never reported, and neither is a name the file only uses as a property', () => {
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: "const { URL } = require('url');\n", replace: '' }] }, { 'src/a.js': "const { URL } = require('url');\nconst u = new URL('http://x');\n" });
  assert.deepEqual(r.uses, []);
});

test('non-JS files are ignored and an unreadable base counts as unknown, never as a finding', () => {
  const py = find({ edits: [{ mode: 'edit', file: 'tool.py', find: 'const total = 1;', replace: '' }] }, { 'tool.py': 'const total = 1;\nprint(total)\n' });
  assert.deepEqual([py.considered, py.uses.length], [0, 0]);
  const missing = find({ edits: [{ mode: 'edit', file: 'src/gone.js', find: 'const total = 1;', replace: '' }] }, {});
  assert.deepEqual([missing.uses.length, missing.unknown], [0, 1]);
  const nomatch = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const total = 2;', replace: '' }] }, { 'src/a.js': 'const total = 1;\nuse(total);\n' });
  assert.deepEqual([nomatch.uses.length, nomatch.unknown], [0, 1]);   // the find text is not in the base: nothing can be said
});

test('a deleted file and a brand-new file are handled without reporting the file own declarations', () => {
  const del = find({ edits: [{ mode: 'delete', file: 'src/db.js' }] });
  assert.deepEqual([del.considered, del.uses.length], [0, 0]);
  const created = find({ edits: [{ mode: 'create', file: 'src/new.js', content: 'const a = 1;\nmodule.exports = { a };\n' }] }, {});
  assert.deepEqual(created.uses, []);
});

test('never throws on junk input', () => {
  for (const args of [undefined, {}, { rawDiff: 5 }, { edits: 'x' }, { edits: [null, 7, {}] }, { rawDiff: 'diff --git a/x.js b/x.js\n@@ garbage' }]) {
    const r = findUndefinedAfterRemoval(args);
    assert.ok(Array.isArray(r.uses));
  }
  const exploding = findUndefinedAfterRemoval({ edits: INCIDENT_EDITS, readBase: () => { throw new Error('git blew up'); } });
  assert.deepEqual([exploding.uses.length, exploding.unknown], [0, 1]);
});

test('removedDeclarations reads variables, destructuring, functions, classes and imports, and ignores code inside strings and comments', () => {
  const text = [
    'const aa = 1; let bb = 2; var cc;', 'const { dd, ee: ff, gg = 3, ...hh } = obj;', 'const [ii, , jj, ...kk] = arr;', 'async function ll() {}', 'function* mm() {}', 'class Nn {}',
    "import oo from 'x';", "import pp, { qq as rr } from 'y';", "import { ss } from 'z';", "import * as tt from 'w';", '// const hidden = 1;', "const text = 'const inString = 1';", 'const x = 1;',
  ].join('\n');
  assert.deepEqual([...removedDeclarations(text)].sort(), ['Nn', 'aa', 'bb', 'cc', 'dd', 'ff', 'gg', 'hh', 'ii', 'jj', 'kk', 'll', 'mm', 'oo', 'pp', 'rr', 'ss', 'text', 'tt']);   // one-letter names are not reported (noise)
});

test('boundNames adds parameters and catch bindings, and does not treat an if() condition as a parameter list', () => {
  const b = boundNames('function f(alpha, beta = 1) {}\nconst g = (gamma) => gamma;\nconst h = delta => delta;\ntry {} catch (epsilon) {}\nif (zeta) {\n}\nwhile (eta) {\n}\n');
  for (const nm of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) assert.ok(b.has(nm), nm);
  assert.equal(b.has('zeta'), false);
  assert.equal(b.has('eta'), false);
});

test('boundNames does not throw on an unbalanced parameter list and keeps the declarations around it', () => {
  const text = 'const keptValue = 1;\nfunction runWork(a, b\n' + 'const laterValue = 2;\n';
  let b;
  assert.doesNotThrow(() => { b = boundNames(text); });
  assert.ok(b.has('keptValue'));
  assert.ok(b.has('laterValue'));
  assert.ok(b.has('runWork'));
});

test('stripNonCode keeps line numbers and template expressions, and blanks comments and string contents', () => {
  const src = "a = 'x y';\n/* c1\nc2 */ b = `t ${inner + `n ${deep}`} u`;\n// tail\nc = 1;";
  const out = stripNonCode(src);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.doesNotMatch(out, /x y|c1|c2|tail/);
  assert.match(out, /inner/);
  assert.match(out, /deep/);
});

test('a regex literal is not code (its words are not uses) and a division is not mistaken for one', () => {
  const out = stripNonCode("const r = /filed 1 item(s) to \\/x\\/[/]/g;\nconst q = a / filed / b;\nreturn /filed/;\n");   // (a regex right after a ')' is read as a division: a known, rare gap)
  const lines = out.split('\n');
  assert.doesNotMatch(lines[0], /filed|item/);
  assert.match(lines[1], /a \/ filed \/ b/);                       // division: kept as code
  assert.doesNotMatch(lines[2], /filed/);
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const filed = 1;\n', replace: '' }] }, { 'src/a.js': 'const filed = 1;\nassert.match(reason, /routed 1 item, filed 1/);\n' });
  assert.deepEqual(r.uses, []);
});

test('applyHunks refuses a diff whose context does not match the base', () => {
  const good = changesFromDiff('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n')[0].hunks;
  assert.equal(applyHunks('one\ntwo\n', good), 'one\nTWO\n');
  assert.equal(applyHunks('uno\ntwo\n', good), null);
  const ins = changesFromDiff('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,0 +2,1 @@\n+mid\n')[0].hunks;
  assert.equal(applyHunks('one\ntwo\n', ins), 'one\nmid\ntwo\n');
});

test('changesFromEdits groups ops per file in order and keeps create/delete apart', () => {
  const c = changesFromEdits([{ mode: 'edit', file: 'a.js', find: 'x', replace: 'y' }, { mode: 'edit', file: 'a.js', find: 'y', replace: 'z' }, { mode: 'create', file: 'b.js', content: 'q' }, { mode: 'delete', file: 'c.js' }]);
  assert.deepEqual(c.map((x) => [x.file, x.edits.length, x.isNew, x.isDeleted]), [['a.js', 2, false, false], ['b.js', 0, true, false], ['c.js', 0, false, true]]);
});

const METHOD_BASE = 'function renderProviderToggle() {\n  return 1;\n}\nclass Pane {\n  init() {\n    this.renderProviderToggle();\n  }\n}\n';
const METHOD_EDIT = (extra) => [{ mode: 'edit', file: 'static/chat.js', find: 'function renderProviderToggle() {\n  return 1;\n}\nclass Pane {\n', replace: `class Pane {\n  renderProviderToggle() {\n    return 1;\n  }\n${extra || ''}` }];

test('a top-level function turned into a class method with only this.name() calls is not flagged, and the skipped definition is recorded', () => {
  const r = find({ edits: METHOD_EDIT() }, { 'static/chat.js': METHOD_BASE });
  assert.deepEqual(r.uses, []);
  assert.deepEqual(r.ignoredMethodDefs, [{ file: 'static/chat.js', name: 'renderProviderToggle', line: 2 }]);
});

test('a surviving bare call or callback-style call is still flagged next to a same-named method', () => {
  for (const call of ['renderProviderToggle();', 'renderProviderToggle(function () {', 'renderProviderToggle(() => {']) {
    const base = METHOD_BASE + `${call}\n`;
    const r = find({ edits: METHOD_EDIT() }, { 'static/chat.js': base });
    assert.deepEqual(names(r), ['renderProviderToggle'], call);
    assert.match(r.uses[0].lines[0].text, /^renderProviderToggle\(/);
  }
});

test('async/static methods, optional chaining and comments are not uses', () => {
  const base = 'function chatRender() {}\n// chatRender() is gone\nclass A {\n  async chatRender() {}\n  static chatRender() {}\n  go(o) { o?.chatRender(); this.chatRender(); }\n}\n';
  const r = find({ edits: [{ mode: 'edit', file: 'a.js', find: 'function chatRender() {}\n', replace: '' }] }, { 'a.js': base });
  assert.deepEqual(r.uses, []);
  assert.equal(r.ignoredMethodDefs.length, 2);
});

test('usesOf reports each line once and only real uses', () => {
  const post = 'const x = f(name, name);\nobj.name = 1;\nreturn { name: 1 };\nreturn { name };\n';
  assert.deepEqual(usesOf(post, 'name').map((u) => u.line), [1, 4]);
});

// 2026-12-14 (agent-manager task ...1797305054574): a key on its own line of a multi-line object literal is a property name, not a use of the removed binding.
test('an object key on its own line, and a member access after a dot, are not uses of the removed declaration', () => {
  const base = 'const hubCache = new Map();\nconst ctx = {\n  hubCache: (dir) => dir,\n  other: 1,\n};\nuse(ctx.hubCache(found.dir));\n';
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const hubCache = new Map();\n', replace: '' }] }, { 'src/a.js': base });
  assert.deepEqual(r.uses, []);
});

test('a key after a comment line or blank line in a multi-line literal is still a key', () => {
  const base = 'const xx = 1;\nconst o = {\n  a: 1,\n\n  // the next key\n  xx: 2,\n};\n';
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const xx = 1;\n', replace: '' }] }, { 'src/a.js': base });
  assert.deepEqual(r.uses, []);
});

test('a bare use and the shorthand { xx } still block, also inside a multi-line literal', () => {
  for (const tail of ['use(xx);\n', 'const o = { xx };\n', 'const o = {\n  a: 1,\n  xx,\n};\n', 'const o = {\n  a: xx,\n};\n', 'const t = c\n  ? xx : 1;\n', 'const w = c ?\n  xx : 2;\n', 'const w = f(a,\n  b) ||\n  xx : 2;\n']) {
    const base = `const xx = 1;\n${tail}`;
    const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const xx = 1;\n', replace: '' }] }, { 'src/a.js': base });
    assert.deepEqual(names(r), ['xx'], JSON.stringify(tail));
  }
});

test('a name after an ordinary line end (not { or ,) at the start of a line followed by a colon is still a use', () => {
  const base = 'const xx = 1;\nconst t = cond\n  ? 1\n  : 2;\nconst v = c ? a :\n  xx ? 1 : 2;\nconst w = c ?\n  xx : 2;\n';
  const r = find({ edits: [{ mode: 'edit', file: 'src/a.js', find: 'const xx = 1;\n', replace: '' }] }, { 'src/a.js': base });
  assert.deepEqual(names(r), ['xx']);
});
