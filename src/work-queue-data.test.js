'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { workQueuePage, cli } = require('./work-queue-data.js');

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

test('countsOnly answers the counts alone and reads no records', (t) => {
  const { env } = world(t, [row('a', 'task', 1, { severity: 'muted' })]);
  delete env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
  assert.deepStrictEqual(workQueuePage({ countsOnly: true }, env), { counts: { all: 1, red: 0, orange: 0, yellow: 0, muted: 1 } });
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
