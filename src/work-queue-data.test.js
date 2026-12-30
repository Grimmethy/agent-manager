'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { workQueuePage, cli } = require('./work-queue-data.js');
const workQueuePins = require('./work-queue-pins.js');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

// A real temp project: order file, registry, two queues, a features folder and a friction ledger. Nothing outside it is read.
function world(t, orderRows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wq-data-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    AGENT_MANAGER_ORDER_FILE: path.join(dir, 'order.json'),
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(dir, 'projects.json'),
    AGENT_MANAGER_FRICTION_LEDGER: path.join(dir, 'ledger.jsonl'),
    AGENT_MANAGER_FEATURES_DIR: path.join(dir, 'features'),
  };
  const one = path.join(dir, 'one');
  const two = path.join(dir, 'two');
  write(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH, [{ label: 'one', pipelineDir: one }, { label: 'two', pipelineDir: two }]);
  if (orderRows !== undefined) write(env.AGENT_MANAGER_ORDER_FILE, orderRows);
  write(path.join(dir, 'features', 'alpha', 'checklist.md'), '\n# Checklist: Alpha entry\n\n- [x] a\n- [ ] b\n');
  write(path.join(dir, 'features', 'beta', 'checklist.md'), '# Checklist: Beta entry\n\n- [x] a\n');
  return { dir, env, one, two };
}

const row = (id, kind, number, extra) => Object.assign({ id, kind, parent: null, number, severity: 'none', reason: `why ${id}` }, extra);

test('removing a pin leaves an unpin record in the pins file: the id, its old number and the order file mtime', (t) => {
  const { dir, env } = world(t, [row('a', 'task', 1)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(dir, 'pins.json');
  workQueuePins.setPin(env, { id: 'a', number: 3 });
  workQueuePins.removePin(env, { id: 'a' });
  const entries = JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_PINS, 'utf8'));
  const record = entries.find((e) => e.id === 'a');
  assert.deepStrictEqual(record, { id: 'a', unpinned: true, wasNumber: 3, orderMtimeAtUnpin: fs.statSync(env.AGENT_MANAGER_ORDER_FILE).mtimeMs });
  assert.deepStrictEqual(workQueuePins.readPins(env), []);
  assert.deepStrictEqual(Object.keys(workQueuePins.readUnpinRecords(env)), ['a']);
});

test('removing a pin with no order file records orderMtimeAtUnpin as null', (t) => {
  const { dir, env } = world(t);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(dir, 'pins.json');
  workQueuePins.setPin(env, { id: 'a', number: 3 });
  workQueuePins.removePin(env, { id: 'a' });
  const record = JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_PINS, 'utf8')).find((e) => e.id === 'a');
  assert.deepStrictEqual(record, { id: 'a', unpinned: true, wasNumber: 3, orderMtimeAtUnpin: null });
  assert.deepStrictEqual(Object.keys(workQueuePins.readUnpinRecords(env)), ['a']);
});

function manyRows(n) {
  return Array.from({ length: n }, (_, i) => row(`t${i + 1}`, 'task', i + 1));
}

test('a page is 50 rows in the order file order, with the total and the counts, never everything', (t) => {
  const rows = manyRows(120);
  rows[70].severity = 'red';
  rows[3].severity = 'yellow';
  const { env } = world(t, rows);
  const first = workQueuePage({}, env);
  assert.deepStrictEqual(first.rows.map((r) => r.id), rows.slice(0, 50).map((r) => r.id));
  assert.strictEqual(first.totalCount, 120);
  assert.strictEqual(first.page, 1);
  assert.strictEqual(first.pageSize, 50);
  assert.deepStrictEqual(first.counts, { all: 120, red: 1, orange: 0, yellow: 1, muted: 0 });
  const third = workQueuePage({ page: '3' }, env);
  assert.strictEqual(third.rows.length, 20);
  assert.strictEqual(third.rows[0].id, 't101');
  assert.strictEqual(third.rows[0].rank, '101');
});

test('the rows are never re-sorted by severity', (t) => {
  const { env } = world(t, [row('a', 'task', 1), row('b', 'task', 2, { severity: 'red' }), row('c', 'task', 3, { severity: 'yellow' })]);
  assert.deepStrictEqual(workQueuePage({}, env).rows.map((r) => r.id), ['a', 'b', 'c']);
});

test('a row carries id, title, status, rank, severity, kind, featureSlug and blocks, joined from records, features and the ledger', (t) => {
  const { env, one, two } = world(t, [
    row('fix1', 'fix', 1, { severity: 'red', blocks: ['alpha'] }),
    row('alpha', 'feature', 2),
    row('piece1', 'task', 2, { parent: 'alpha', number: '2.1' }),
    row('fix2', 'fix', 3, { severity: 'yellow' }),
    row('beta', 'feature', 4),
  ]);
  write(path.join(one, 'queue', 'review', 'fix1.json'), { id: 'fix1', title: 'The first fix', kind: 'friction', blocks: ['other'] });
  write(path.join(two, 'queue', 'drafting', 'worker-1', 'piece1.json'), { id: 'piece1', title: 'A piece', featureSlug: 'alpha' });
  write(path.join(two, 'queue', 'pending', 'fix2.json'), { id: 'fix2', title: 'The second fix', blocks: ['beta'] });
  write(env.AGENT_MANAGER_FRICTION_LEDGER, ['{"taskId":"fix1","blocksWork":false,"whatSeen":"old"}', 'not json', '{"taskId":"fix1","blocksWork":true,"whatSeen":"stuck"}'].join('\n'));
  const page = workQueuePage({}, env);
  const byId = Object.fromEntries(page.rows.map((r) => [r.id, r]));
  const pick = (r) => ({ title: r.title, status: r.status, rank: r.rank, severity: r.severity, kind: r.kind, featureSlug: r.featureSlug, blocks: r.blocks, project: r.project });
  assert.deepStrictEqual(pick(byId.fix1), { title: 'The first fix', status: 'review', rank: '1', severity: 'red', kind: 'fix', featureSlug: null, blocks: ['alpha'], project: 'one' });
  assert.strictEqual(byId.fix1.name, 'The first fix');
  assert.strictEqual(byId.fix1.chip, 'BLOCKS #2');
  assert.deepStrictEqual(byId.fix1.friction, { blocksWork: true, whatSeen: 'stuck' });
  assert.deepStrictEqual(pick(byId.piece1), { title: 'A piece', status: 'drafting', rank: '2.1', severity: null, kind: 'task', featureSlug: 'alpha', blocks: [], project: 'two' });
  assert.strictEqual(byId.piece1.depth, 1);
  assert.deepStrictEqual(byId.fix2.blocks, ['beta']); // the record's link when the order row has none
  assert.deepStrictEqual(pick(byId.alpha), { title: 'Alpha entry', status: 'open', rank: '2', severity: null, kind: 'feature', featureSlug: 'alpha', blocks: [], project: null });
  assert.strictEqual(byId.beta.status, 'done');
});

test('a hub piece takes its hub\'s feature', (t) => {
  const { env, one } = world(t, [row('p1', 'task', 1)]);
  write(path.join(one, 'queue', 'pending', 'p1.json'), { id: 'p1', title: 'x', parentHub: 'hubby' });
  write(path.join(one, 'queue', 'coordinating', 'hubby.json'), { id: 'hubby', featureSlug: 'alpha' });
  assert.strictEqual(workQueuePage({}, env).rows[0].featureSlug, 'alpha');
});

test('kinds keeps the shared numbers and the children flags; counts follow the kinds', (t) => {
  const { env } = world(t, [
    row('t1', 'task', 1),
    row('alpha', 'feature', 2),
    row('piece1', 'task', 2, { parent: 'alpha', number: '2.1', severity: 'red' }),
    row('fix1', 'fix', 3, { severity: 'yellow' }),
  ]);
  const page = workQueuePage({ kinds: 'feature,fix' }, env);
  assert.deepStrictEqual(page.rows.map((r) => [r.id, r.number]), [['alpha', '2'], ['fix1', '3']]);
  assert.strictEqual(page.rows[0].hasChildren, false);
  assert.strictEqual(page.rows[0].collapsed, false);
  assert.deepStrictEqual(page.counts, { all: 2, red: 0, orange: 0, yellow: 1, muted: 0 });
  const all = workQueuePage({}, env).rows.find((r) => r.id === 'alpha');
  assert.strictEqual(all.hasChildren, true);
  assert.strictEqual(all.collapsed, false); // a red child
});

test('severity filters the rows and the total, not the counts', (t) => {
  const rows = manyRows(60);
  for (let i = 0; i < 55; i += 1) rows[i].severity = 'orange';
  const { env } = world(t, rows);
  const page = workQueuePage({ severity: 'orange', page: 2 }, env);
  assert.strictEqual(page.totalCount, 55);
  assert.strictEqual(page.rows.length, 5);
  assert.strictEqual(page.counts.all, 60);
  assert.strictEqual(workQueuePage({ severity: 'all' }, env).totalCount, 60);
});

test('records without the new fields, missing records, unreadable records and unreadable rows are shown and counted in the note', (t) => {
  const { env, one } = world(t, [row('plain', 'task', 1), row('gone', 'task', 2), row('broken', 'task', 3), { nonsense: true }, row('../up', 'task', 5), row('nope', 'feature', 6)]);
  write(path.join(one, 'queue', 'pending', 'plain.json'), { id: 'plain', title: 'Plain' });
  write(path.join(one, 'queue', 'blocked', 'broken.json'), '{ half');
  write(path.join(one, 'queue', 'up.json'), { title: 'outside a state folder' });
  const page = workQueuePage({}, env);
  const byId = Object.fromEntries(page.rows.filter((r) => r.id).map((r) => [r.id, r]));
  assert.strictEqual(byId.plain.severity, null);
  assert.strictEqual(byId.gone.title, 'gone');
  assert.strictEqual(byId.gone.status, null);
  assert.strictEqual(byId.broken.status, 'blocked');
  assert.strictEqual(byId['../up'].title, '../up');
  assert.deepStrictEqual(page.note, { malformed: 1, noRecord: 4, unreadable: 1, withoutFields: 1 });
});

test('a missing or corrupted order file is a 500 with a message', (t) => {
  const { env } = world(t);
  assert.throws(() => workQueuePage({}, env), (e) => e.status === 500 && /order file is missing/.test(e.message));
  write(env.AGENT_MANAGER_ORDER_FILE, '[{"id":');
  assert.throws(() => workQueuePage({}, env), (e) => e.status === 500 && /corrupted .*not JSON/.test(e.message));
  write(env.AGENT_MANAGER_ORDER_FILE, { rows: [] });
  assert.throws(() => workQueuePage({ countsOnly: true }, env), (e) => e.status === 500 && /corrupted .*not a list/.test(e.message));
});

test('a page out of bounds or a bad argument is a 400; an empty queue still has page 1', (t) => {
  const { env } = world(t, manyRows(60));
  const bad = (args, pattern) => assert.throws(() => workQueuePage(args, env), (e) => e.status === 400 && pattern.test(e.message), JSON.stringify(args));
  bad({ page: 3 }, /page 3 is out of bounds: there are 2 pages/);
  bad({ page: 0 }, /page must be/);
  bad({ page: '-1' }, /page must be/);
  bad({ page: 'two' }, /page must be/);
  bad({ pageSize: 51 }, /pageSize must be 50 or less/);
  bad({ pageSize: '1.5' }, /pageSize must be/);
  bad({ kinds: 'feature,cat' }, /kinds must/);
  bad({ severity: 'blue' }, /severity must/);
  bad({ severity: 'orange', page: 2 }, /there is 1 page/);
  write(env.AGENT_MANAGER_ORDER_FILE, []);
  assert.deepStrictEqual(workQueuePage({}, env).rows, []);
});

test('countsOnly answers the severity counts and the filter counts, and no rows', (t) => {
  const { env } = world(t, [row('a', 'task', 1, { severity: 'muted' })]);
  const answer = workQueuePage({ countsOnly: true }, env);
  assert.deepStrictEqual(Object.keys(answer), ['counts', 'filterCounts']);
  assert.deepStrictEqual(answer.counts, { all: 1, red: 0, orange: 0, yellow: 0, muted: 1 });
  assert.strictEqual(answer.filterCounts.all, 1);
});

// A queue with one record of each shape: ranked and not ranked, a hub, a piece, an ad-hoc task, a done one, in both projects.
function stage2(t) {
  const w = world(t, [row('fix1', 'fix', 1, { severity: 'orange' }), row('alpha', 'feature', 2), row('ranked', 'task', 2, { parent: 'alpha', number: '2.1' }), row('old-done', 'task', 3), row('gone', 'task', 4)]);
  const put = (dir, state, id, record, age) => {
    const file = path.join(dir, 'queue', state, `${id}.json`);
    write(file, Object.assign({ id, title: `Title of ${id}` }, record));
    const at = new Date(Date.UTC(2026, 0, 1) - (age || 0) * 1000);
    fs.utimesSync(file, at, at);
    return file;
  };
  put(w.one, 'pending', 'fix1', {});
  put(w.one, 'blocked', 'ranked', { domain: 'adhoc' });
  put(w.one, 'done', 'old-done', {});
  put(w.one, 'coordinating', 'the-hub', { subTasks: [{ id: 'piece' }] }, 1);
  put(w.one, 'needs-clarification', 'piece', { parentHub: 'the-hub' }, 2);
  put(w.one, 'adhoc', 'waiting', {}, 3);
  put(w.one, 'done', 'adhoc-finished', {}, 4);
  put(w.one, 'drafting/worker-1', 'being-written', {}, 5);
  put(w.two, 'pending', 'other-project', { kind: 'friction' }, 6);
  return Object.assign(w, { put });
}

const ids = (answer) => answer.rows.map((r) => r.id);

test('every task is a row: the order file first, then the others newest first; done tasks it does not name only under Done', (t) => {
  const { env } = stage2(t);
  const all = workQueuePage({}, env);
  assert.deepStrictEqual(ids(all), ['fix1', 'alpha', 'ranked', 'old-done', 'gone', 'waiting', 'being-written', 'other-project', 'the-hub', 'piece']);
  assert.deepStrictEqual(all.rows.map((r) => r.kind), ['fix', 'feature', 'adhoc', 'task', 'task', 'adhoc', 'task', 'fix', 'hub', 'lane']);
  assert.deepStrictEqual(all.rows.slice(-2).map((r) => r.number), ['', '']);
  assert.deepStrictEqual(all.waiting, { first: 'the-hub', count: 2 });
  assert.strictEqual(all.totalCount, 10);
  assert.strictEqual(all.filterCounts.all, 10);
  assert.strictEqual(all.rows[2].depth, 1);
  assert.strictEqual(all.rows.find((r) => r.id === 'alpha').hasChildren, true);
});

test('each filter counts and lists the records of its queue folder', (t) => {
  const { env } = stage2(t);
  const counts = workQueuePage({}, env).filterCounts;
  assert.deepStrictEqual(counts, { all: 10, pending: 2, drafting: 1, review: 0, approved: 0, blocked: 1, 'needs-clarification': 1, coordinating: 1, 'awaiting-confirm': 0, done: 2, adhoc: 2, fixes: 2, triage: 7 });
  const list = (filter) => ids(workQueuePage({ filter }, env));
  assert.deepStrictEqual(list('pending'), ['fix1', 'other-project']);
  assert.deepStrictEqual(list('drafting'), ['being-written']);
  assert.deepStrictEqual(list('blocked'), ['ranked']);
  assert.deepStrictEqual(list('needs-clarification'), ['piece']);
  assert.deepStrictEqual(list('coordinating'), ['the-hub']);
  assert.deepStrictEqual(list('done'), ['old-done', 'adhoc-finished']);
  assert.deepStrictEqual(list('adhoc'), ['ranked', 'waiting']);
  assert.deepStrictEqual(list('fixes'), ['fix1', 'other-project']);
  assert.deepStrictEqual(list('review'), []);
  assert.deepStrictEqual(list('no-such-filter'), ids(workQueuePage({}, env)));
  const blocked = workQueuePage({ filter: 'blocked' }, env);
  assert.deepStrictEqual([blocked.rows[0].depth, blocked.rows[0].parent, blocked.rows[0].state, blocked.rows[0].adhocShaped, blocked.totalCount], [0, null, 'blocked', true, 1]);
  assert.strictEqual(blocked.counts.all, 1);
});

test('a project lists its own tasks only, by label or as the active project\'s folder', (t) => {
  const { env, two, dir } = stage2(t);
  assert.deepStrictEqual(ids(workQueuePage({ project: 'two' }, env)), ['other-project']);
  assert.strictEqual(workQueuePage({ project: 'two' }, env).filterCounts.pending, 1);
  assert.deepStrictEqual(ids(workQueuePage({ project: 'active', activeDir: two }, env)), ['other-project']);
  assert.deepStrictEqual(ids(workQueuePage({ project: 'active' }, env)), []);
  write(path.join(dir, 'loose', 'queue', 'pending', 'unregistered.json'), { id: 'unregistered' });
  assert.deepStrictEqual(ids(workQueuePage({ project: 'active', activeDir: path.join(dir, 'loose') }, env)), ['unregistered']);
});

test('a pipeline registered under a second path by a symlink is listed once; a record in two folders is one row under both', (t) => {
  const { env, one, two, put, dir } = stage2(t);
  const link = path.join(dir, 'link');
  fs.symlinkSync(one, link);
  write(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH, [{ label: 'one', pipelineDir: one }, { label: 'one-again', pipelineDir: link }, { label: 'two', pipelineDir: two }]);
  assert.strictEqual(workQueuePage({}, env).totalCount, 10);
  put(one, 'blocked', 'piece', { parentHub: 'the-hub' }, 2);
  const counts = workQueuePage({}, env).filterCounts;
  assert.deepStrictEqual([counts.all, counts.blocked, counts['needs-clarification']], [10, 2, 1]);
});

test('the search finds a title or an id in any task, flat, before paging', (t) => {
  const { env } = stage2(t);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'title of ranked' }, env)), ['ranked']);
  assert.strictEqual(workQueuePage({ q: 'title of ranked' }, env).rows[0].depth, 0);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'ALPHA entry' }, env)), ['alpha']);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'finished', filter: 'done' }, env)), ['adhoc-finished']);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'nothing like this' }, env)), []);
  assert.strictEqual(workQueuePage({ q: 'title' }, env).filterCounts.pending, 2);
});

test('the index keeps titles so an unchanged record is not read again, reads a changed one, and drops what is gone', (t) => {
  const { env, one, put, dir } = stage2(t);
  env.AGENT_MANAGER_WORK_QUEUE_INDEX = path.join(dir, 'idx.json');
  workQueuePage({}, env);
  const saved = () => JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_INDEX, 'utf8')).files;
  const file = path.join(one, 'queue', 'needs-clarification', 'piece.json');
  assert.strictEqual(saved()[file].summary.title, 'Title of piece');
  assert.ok(!Object.keys(saved()).some((f) => f.includes(`${path.sep}done${path.sep}`)));
  const index = JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_INDEX, 'utf8'));
  index.files[file].summary.title = 'only in the index';
  write(env.AGENT_MANAGER_WORK_QUEUE_INDEX, index);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'only in the index' }, env)), ['piece']);
  put(one, 'needs-clarification', 'piece', { title: 'A new title, longer than before' }, 2);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'new title' }, env)), ['piece']);
  fs.rmSync(file);
  workQueuePage({ project: 'two' }, env);
  assert.ok(saved()[file], 'a list of one project keeps the others');
  workQueuePage({}, env);
  assert.strictEqual(saved()[file], undefined);
});

test('a damaged index is built again, and one that cannot be saved still gives the list', (t) => {
  const { env, dir } = stage2(t);
  env.AGENT_MANAGER_WORK_QUEUE_INDEX = path.join(dir, 'idx.json');
  write(env.AGENT_MANAGER_WORK_QUEUE_INDEX, '{half');
  assert.strictEqual(workQueuePage({}, env).totalCount, 10);
  assert.strictEqual(JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_INDEX, 'utf8')).version, 2);
  env.AGENT_MANAGER_WORK_QUEUE_INDEX = path.join(dir, 'order.json', 'under-a-file.json');
  assert.strictEqual(workQueuePage({}, env).totalCount, 10);
});

test('the command reads its arguments on stdin and answers one JSON line, failures included', (t) => {
  const { env } = world(t, manyRows(3));
  const run = (input) => JSON.parse(execFileSync('node', [path.join(__dirname, 'work-queue-data.js')], { input, env: Object.assign({ PATH: process.env.PATH }, env), encoding: 'utf8' }));
  assert.strictEqual(run('{"pageSize":2}').rows.length, 2);
  assert.strictEqual(run('').ok, true);
  assert.deepStrictEqual([run('{"page":9}').ok, run('{"page":9}').status], [false, 400]);
  assert.strictEqual(run('{oops').status, 400);
  let said = '';
  cli({ stdin: () => '{}', out: (s) => { said += s; }, env: Object.assign({}, env, { AGENT_MANAGER_ORDER_FILE: path.join(env.HOME, 'none.json') }) });
  assert.strictEqual(JSON.parse(said).status, 500);
});

test('two order rows with one id, a task in each of two projects, each get their own record', (t) => {
  const { env, one, two } = world(t, [row('same', 'task', 1), row('same', 'task', 2)]);
  write(path.join(one, 'queue', 'pending', 'same.json'), { id: 'same', title: 'In one' });
  write(path.join(two, 'queue', 'blocked', 'same.json'), { id: 'same', title: 'In two' });
  const rows = workQueuePage({}, env).rows;
  assert.deepStrictEqual(rows.map((r) => [r.title, r.state, r.project]), [['In one', 'pending', 'one'], ['In two', 'blocked', 'two']]);
  assert.deepStrictEqual(rows.map((r) => [r.id, r.kind]), [['same', 'task'], ['same', 'task']]);
});

test('an ad-hoc task counts under Adhoc whatever its kind: by its domain, or by its id', (t) => {
  const { env, one, put } = stage2(t);
  put(one, 'blocked', 'ad-piece', { parentHub: 'the-hub', domain: 'adhoc' }, 7);
  put(one, 'blocked', 'adhoc-by-name', { parentHub: 'the-hub' }, 8);
  const answer = workQueuePage({ filter: 'adhoc' }, env);
  assert.deepStrictEqual(ids(answer), ['ranked', 'waiting', 'ad-piece', 'adhoc-by-name']);
  assert.deepStrictEqual(answer.rows.slice(2).map((r) => r.kind), ['lane', 'lane']);
  assert.strictEqual(answer.filterCounts.adhoc, 4);
});

test('a folder listed twice keeps its first label, and no active folder means no rows even beside a queue', (t) => {
  const { env, one, dir } = stage2(t);
  write(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH, [{ label: 'one', pipelineDir: one }, { label: 'one-again', pipelineDir: one }]);
  assert.ok(ids(workQueuePage({ project: 'one' }, env)).includes('the-hub'));
  write(path.join(dir, 'queue', 'pending', 'where-the-command-runs.json'), { id: 'where-the-command-runs' });
  const from = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(from));
  assert.deepStrictEqual(ids(workQueuePage({ project: 'active' }, env)), []);
});

test('a list of one project that reads something saves the others too, and an index of another version is not used', (t) => {
  const { env, one, two, put, dir } = stage2(t);
  env.AGENT_MANAGER_WORK_QUEUE_INDEX = path.join(dir, 'idx.json');
  workQueuePage({}, env);
  const kept = path.join(one, 'queue', 'needs-clarification', 'piece.json');
  put(two, 'pending', 'later', {}, 9);
  workQueuePage({ project: 'two' }, env);
  const index = JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_INDEX, 'utf8'));
  assert.ok(index.files[kept] && index.files[path.join(two, 'queue', 'pending', 'later.json')]);
  index.version = 0;
  index.files[kept].summary.title = 'from an old index';
  write(env.AGENT_MANAGER_WORK_QUEUE_INDEX, index);
  assert.deepStrictEqual(ids(workQueuePage({ q: 'from an old index' }, env)), []);
});

test('a pinned row takes its number and the rest renumber, with the pin on the row; a task outside the order can be pinned', (t) => {
  const { env, one } = world(t, [row('a', 'task', 1), row('alpha', 'feature', 2), row('p1', 'task', 2, { parent: 'alpha', number: '2.1' }), row('b', 'task', 3)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(env.HOME, 'pins.json');
  write(path.join(one, 'queue', 'blocked', 'loose.json'), { id: 'loose', title: 'Loose' });
  write(env.AGENT_MANAGER_WORK_QUEUE_PINS, [{ id: 'b', number: 1, note: 'first', at: '2026-01-02T00:00:00Z' }, { id: 'loose', number: 3, note: '', at: '2026-01-01T00:00:00Z' }]);
  const page = workQueuePage({}, env);
  assert.deepStrictEqual(page.rows.map((r) => [r.id, r.number, r.pinned || null]), [['b', '1', 1], ['a', '2', null], ['loose', '3', 3], ['alpha', '4', null], ['p1', '4.1', null]]);
  assert.deepStrictEqual([page.rows[0].pinNote, page.rows[2].title], ['first', 'Loose']);
});

test('a pin wins over the place a blocking fix would take, and the fix keeps its link', (t) => {
  const { env, one } = world(t, [row('fix1', 'fix', 1, { severity: 'red', blocks: ['b'] }), row('b', 'task', 2), row('c', 'task', 3)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(env.HOME, 'pins.json');
  write(path.join(one, 'queue', 'pending', 'fix1.json'), { id: 'fix1', title: 'Fix', blocks: ['b'] });
  write(env.AGENT_MANAGER_WORK_QUEUE_PINS, [{ id: 'b', number: 1, at: '2026-01-02T00:00:00Z' }]);
  const page = workQueuePage({}, env);
  assert.deepStrictEqual(page.rows.map((r) => [r.id, r.number]), [['b', '1'], ['fix1', '2'], ['c', '3']]);
  assert.deepStrictEqual(page.rows[1].blocks, ['b']);
});

test('waiting rows come last without a number, flat, and no numbered fix is drawn among them', (t) => {
  const { env, one } = world(t, [
    row('alpha', 'feature', 1),
    row('asks', 'task', 1, { parent: 'alpha', number: undefined, group: 'waiting' }),
    row('held', 'task', 2, { number: undefined, group: 'waiting' }),
    row('fix1', 'fix', 2, { severity: 'orange', blocks: ['held'] }),
    row('b', 'task', 3),
  ]);
  write(path.join(one, 'queue', 'blocked', 'held.json'), { id: 'held', title: 'Held' });
  write(path.join(one, 'queue', 'needs-clarification', 'asks.json'), { id: 'asks', title: 'Asks' });
  write(path.join(one, 'queue', 'pending', 'fix1.json'), { id: 'fix1', title: 'Fix', blocks: ['held'] });
  write(path.join(one, 'queue', 'awaiting-confirm', 'unnamed.json'), { id: 'unnamed', title: 'Unnamed' });
  write(path.join(one, 'queue', 'blocked', 'stuck.json'), { id: 'stuck', title: 'Stuck' });
  const past = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(path.join(one, 'queue', 'blocked', 'stuck.json'), past, past);
  const page = workQueuePage({}, env);
  assert.deepStrictEqual(page.rows.map((r) => [r.id, r.number, r.depth]), [['alpha', '1', 0], ['fix1', '2', 0], ['b', '3', 0], ['asks', '', 0], ['held', '', 0], ['unnamed', '', 0], ['stuck', '', 0]]);
  assert.deepStrictEqual([page.rows[1].chip, page.rows[1].blocks], ['BLOCKING', ['held']]);
  assert.deepStrictEqual(page.waiting, { first: 'asks', count: 4 });
  assert.strictEqual(page.totalCount, 7);
  assert.strictEqual(workQueuePage({ severity: 'orange' }, env).waiting, undefined);
});

test('a pin numbers a waiting row; the other waiting rows stay last and unnumbered', (t) => {
  const { env, one } = world(t, [row('a', 'task', 1), row('held', 'task', 2, { number: undefined, group: 'waiting' }), row('asks', 'task', 3, { number: undefined, group: 'waiting' })]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(env.HOME, 'pins.json');
  write(path.join(one, 'queue', 'blocked', 'held.json'), { id: 'held' });
  write(path.join(one, 'queue', 'blocked', 'asks.json'), { id: 'asks' });
  write(env.AGENT_MANAGER_WORK_QUEUE_PINS, [{ id: 'asks', number: 1, at: '2026-01-02T00:00:00Z' }]);
  const page = workQueuePage({}, env);
  assert.deepStrictEqual(page.rows.map((r) => [r.id, r.number]), [['asks', '1'], ['a', '2'], ['held', '']]);
  assert.deepStrictEqual(page.waiting, { first: 'held', count: 1 });
});

test('a pins file that cannot be read shows the list without pins and says so', (t) => {
  const { env } = world(t, [row('a', 'task', 1)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(env.HOME, 'pins.json');
  write(env.AGENT_MANAGER_WORK_QUEUE_PINS, '{ half');
  const page = workQueuePage({}, env);
  assert.deepStrictEqual(page.rows.map((r) => r.id), ['a']);
  assert.match(page.note.pins, /corrupted/);
});

test('the triage filter lists open tasks only, in group order, and a group narrows it; the whole group is listed for a bulk action', (t) => {
  const { env, one } = world(t, [row('a', 'task', 1), row('alpha', 'feature', 2), row('b', 'task', 3)]);
  write(path.join(one, 'queue', 'pending', 'a.json'), { id: 'a', title: 'Newer', createdAt: '2026-12-01T00:00:00Z' });
  write(path.join(one, 'queue', 'blocked', 'b.json'), { id: 'b', title: 'Older', createdAt: '2026-10-01T00:00:00Z', history: [{ stage: 'blocked', detail: 'empty diff' }] });
  write(path.join(one, 'queue', 'done', 'c.json'), { id: 'c', title: 'Done' });
  const page = workQueuePage({ filter: 'triage' }, env);
  assert.deepStrictEqual(page.rows.map((r) => [r.id, r.triage.month, r.triage.cause]), [['b', '2026-10', 'empty-diff'], ['a', '2026-12', 'no failure recorded']]);
  assert.deepStrictEqual([page.filterCounts.triage, page.triage.total, page.triage.groups.map((g) => g.key)], [2, 2, ['2026-10|empty-diff', '2026-12|no failure recorded']]);
  assert.deepStrictEqual(workQueuePage({ filter: 'triage', group: '2026-12|no failure recorded' }, env).rows.map((r) => r.id), ['a']);
  assert.deepStrictEqual(workQueuePage({ triageTasks: true, group: '2026-10|empty-diff' }, env).tasks.map((x) => [x.id, x.state, x.project]), [['b', 'blocked', 'one']]);
  assert.strictEqual(workQueuePage({}, env).triage, undefined);
  assert.strictEqual(workQueuePage({}, env).filterCounts.triage, 2);
});

test('a filter and a search show each row with the number it has in the whole list, also after a pin', (t) => {
  const { env, one } = world(t, [row('a', 'task', 1), row('b', 'task', 2), row('c', 'task', 3), row('d', 'task', 4), row('e', 'task', 5)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(env.HOME, 'pins.json');
  for (const id of ['a', 'b', 'c', 'd', 'e']) write(path.join(one, 'queue', id === 'b' || id === 'd' ? 'blocked' : 'pending', `${id}.json`), { id, title: `zq-${id}` });
  const numbers = (page) => page.rows.map((r) => [r.id, r.number]);
  // no pin: the Blocked filter shows b and d with their places 2 and 4, not 1 and 2
  assert.deepStrictEqual(numbers(workQueuePage({}, env)), [['a', '1'], ['b', '2'], ['c', '3'], ['d', '4'], ['e', '5']]);
  assert.deepStrictEqual(numbers(workQueuePage({ filter: 'blocked' }, env)), [['b', '2'], ['d', '4']]);
  // pin d to number 1: every other row moves down one, and the filter shows the same numbers the whole list shows
  write(env.AGENT_MANAGER_WORK_QUEUE_PINS, [{ id: 'd', number: 1, note: '', at: '2026-01-02T00:00:00Z' }]);
  assert.deepStrictEqual(numbers(workQueuePage({}, env)), [['d', '1'], ['a', '2'], ['b', '3'], ['c', '4'], ['e', '5']]);
  assert.deepStrictEqual(numbers(workQueuePage({ filter: 'blocked' }, env)), [['d', '1'], ['b', '3']]);
  assert.deepStrictEqual(numbers(workQueuePage({ q: 'zq-e' }, env)), [['e', '5']]);
  assert.deepStrictEqual(numbers(workQueuePage({ filter: 'pending', q: 'zq-c' }, env)), [['c', '4']]);
});

test('a filtered row that is a child keeps its child number from the whole list, and a row outside the whole list keeps its own', (t) => {
  const { env, one } = world(t, [row('x', 'task', 1), row('alpha', 'feature', 2), row('kid', 'task', 2, { parent: 'alpha', number: '2.1' })]);
  write(path.join(one, 'queue', 'blocked', 'kid.json'), { id: 'kid', title: 'Kid' });
  write(path.join(one, 'queue', 'done', 'finished.json'), { id: 'finished', title: 'Finished' });
  assert.deepStrictEqual(workQueuePage({ filter: 'blocked' }, env).rows.map((r) => [r.id, r.number]), [['kid', '2.1']]);
  assert.deepStrictEqual(workQueuePage({ filter: 'done' }, env).rows.map((r) => [r.id, r.number]), [['finished', '1']]);
});

test('one id in two projects: a filter shows each project\'s row with that row\'s own number from the whole list', (t) => {
  const { env, one, two } = world(t, [row('p', 'task', 1), row('dup', 'task', 2), row('dup', 'task', 3)]);
  write(path.join(one, 'queue', 'pending', 'dup.json'), { id: 'dup', title: 'dup in one' });
  write(path.join(two, 'queue', 'blocked', 'dup.json'), { id: 'dup', title: 'dup in two' });
  write(path.join(one, 'queue', 'pending', 'p.json'), { id: 'p', title: 'p' });
  const whole = workQueuePage({}, env).rows.map((r) => [r.id, r.project, r.number]);
  const blocked = workQueuePage({ filter: 'blocked' }, env).rows.map((r) => [r.id, r.project, r.number]);
  assert.strictEqual(blocked.length, 1);
  assert.deepStrictEqual(blocked[0], whole.find((r) => r[1] === 'two'));
  const pending = workQueuePage({ filter: 'pending' }, env).rows.map((r) => [r.id, r.project, r.number]);
  assert.deepStrictEqual(pending, whole.filter((r) => r[1] === 'one'));
});

test('an unpinned row carries movesNextPass true and a "moves on next pass" label while the order file has not been rewritten since unpin', (t) => {
  const { dir, env } = world(t, [row('a', 'task', 1)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(dir, 'pins.json');
  const one = path.join(dir, 'one');
  fs.mkdirSync(path.join(one, 'queue', 'pending'), { recursive: true });
  write(path.join(one, 'queue', 'pending', 'a.json'), { id: 'a', title: 'A' });
  workQueuePins.setPin(env, { id: 'a', number: 5 });
  workQueuePins.removePin(env, { id: 'a' });
  const page = workQueuePage({}, env);
  const shown = page.rows.find((r) => r.id === 'a');
  assert.strictEqual(shown.movesNextPass, true);
  assert.strictEqual(shown.label, 'moves on next pass');
  const entries = JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_PINS, 'utf8'));
  const record = entries.find((e) => e.id === 'a');
  assert.strictEqual(record.unpinned, true);
  assert.strictEqual(record.wasNumber, 5);
});

test('movesNextPass flips off once the order file is rewritten after the unpin', (t) => {
  const { dir, env } = world(t, [row('a', 'task', 1)]);
  env.AGENT_MANAGER_WORK_QUEUE_PINS = path.join(dir, 'pins.json');
  const one = path.join(dir, 'one');
  fs.mkdirSync(path.join(one, 'queue', 'pending'), { recursive: true });
  write(path.join(one, 'queue', 'pending', 'a.json'), { id: 'a', title: 'A' });
  workQueuePins.setPin(env, { id: 'a', number: 5 });
  workQueuePins.removePin(env, { id: 'a' });
  const entries = JSON.parse(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_PINS, 'utf8'));
  const record = entries.find((e) => e.id === 'a');
  const future = new Date(Date.now() + 10000);
  fs.utimesSync(env.AGENT_MANAGER_ORDER_FILE, future, future);
  const page = workQueuePage({}, env);
  const shown = page.rows.find((r) => r.id === 'a');
  assert.strictEqual(shown.movesNextPass, false);
  assert.strictEqual(shown.label, undefined);
});
