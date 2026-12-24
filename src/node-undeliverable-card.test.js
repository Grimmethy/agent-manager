'use strict';
require('./test-tmp-cleanup');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readUndeliverable, renderUndeliverableCard, logLine, CARD_CSS } = require('./node-undeliverable-card.js');

const ID = 'adhoc-ff-1-1a-scaffold-the-genetics-crate-1796556328078';
function seed(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undeliv-card-'));
  fs.writeFileSync(path.join(dir, 'history.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return dir;
}
const E = (over = {}) => ({ task: ID, name: 'a.json', reason: 'HTTP 409 at 2026-12-19T11:48:00.000Z: no original record for this task', at: '2026-12-19T11:48:00Z', draftSha: 'aaa', diff: 'd', noticeSent: false, ...over });

test('a seeded record shows the count, task id, reason and since-when', () => {
  const html = renderUndeliverableCard('grimm', readUndeliverable(seed([E()])));
  assert.match(html, /grimm: 1 undeliverable/);
  assert.ok(html.includes(ID));
  assert.ok(html.includes('no original record for this task'));
  assert.ok(html.includes('since 2026-12-19T11:48:00Z'));
  assert.ok(html.includes('wok not yet told'));
});

test('the same task id with different draft shas lists twice; an exact repeat lists once', () => {
  const v = readUndeliverable(seed([E(), E({ draftSha: 'bbb', at: '2026-12-20T01:00:00Z' }), E()]));
  assert.equal(v.count, 2);
});

test('a garbage line is counted unreadable and shown, valid lines still render', () => {
  const v = readUndeliverable(seed(['{not json', JSON.stringify({ nope: 1 }), E()]));
  assert.equal(v.unreadable, 2);
  assert.equal(v.count, 1);
  assert.match(renderUndeliverableCard('grimm', v), /2 unreadable lines/);
});

test('a missing file renders the empty state', () => {
  const v = readUndeliverable(path.join(os.tmpdir(), 'no-such-undeliverable-dir'));
  assert.equal(v.count, 0);
  assert.match(renderUndeliverableCard('grimm', v), /0 undeliverable/);
  assert.equal(logLine(v), '');
});

test('html is escaped and the css fits 375 px with no timer', () => {
  const html = renderUndeliverableCard('<g>', readUndeliverable(seed([E({ task: '<script>x</script>' })])));
  assert.equal(html.includes('<script>'), false);
  assert.ok(CARD_CSS.includes('overflow-wrap:anywhere'));
  for (const m of CARD_CSS.matchAll(/(\d+)px/g)) assert.ok(Number(m[1]) <= 375 || false, m[0]);
  assert.equal(/width:\d+px/.test(CARD_CSS), false);
  assert.equal(fs.readFileSync(path.join(__dirname, 'node-undeliverable-card.js'), 'utf8').includes('setInterval'), false);
});

test('the log line names task id, reason and since', () => {
  const line = logLine(readUndeliverable(seed([E()])));
  assert.ok(line.startsWith(`undeliverable 1: ${ID} "`));
  assert.ok(line.includes('since 2026-12-19T11:48:00Z'));
});
