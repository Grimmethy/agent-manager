'use strict';

// The first-pass report card (worker `yield`) of pipeline-ops-workers-panel.js. Run: node --test python/dashboard/static/js/pipeline-ops-workers-yield.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, 'pipeline-ops-workers-panel.js'), 'utf8');
function section(workers) {
  const ctx = vm.createContext({});
  vm.runInContext(source, ctx);
  return vm.runInContext(`renderPipelineOpsWorkersSection(${JSON.stringify({ workers })})`, ctx);
}
const card = (report) => section({ yield: { configured: true, name: 'yield', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], report } });
const ok = (over = {}) => ({ state: 'ok', ageS: 60, pass: 12, decided: 30, pending: 2, topCauses: [{ cause: 'review REJECT', count: 9 }, { cause: 'grounding gate', count: 2 }], causeCount: 2, wouldPass: 3, unreadable: 4, ...over });

test('the card shows the rate, the top causes, the would-pass and unreadable counts, without opening it', () => {
  const html = card(ok());
  assert.match(html, /🎯 first-pass report/);
  assert.match(html, /First pass 40% \(12 of 30 code builds, 2 pending\)/);
  assert.match(html, /9 × review REJECT/);
  assert.ok(html.indexOf('9 × review REJECT') < html.indexOf('2 × grounding gate'));
  assert.match(html, /3 stopped records would pass now · 4 unreadable records/);
  assert.doesNotMatch(html, /stale|more causes/);
});

test('a stale report says so and keeps the figures', () => {
  const html = card(ok({ state: 'stale', ageS: 90000 }));
  assert.match(html, />stale<\/span> report written 25h 0m ago/);
  assert.match(html, /First pass 40%/);
});

test('a missing and an unreadable report are named, with no figures', () => {
  assert.match(card({ state: 'missing' }), />no report<\/span>/);
  assert.match(card({ state: 'unreadable' }), />report unreadable<\/span>/);
  assert.doesNotMatch(card({ state: 'missing' }) + card({ state: 'unreadable' }), /First pass \d|records would pass now ·|undefined|NaN/);
});

test('nothing decided, no causes, and causes beyond the shown ones', () => {
  const none = card(ok({ pass: 0, decided: 0, topCauses: [], causeCount: 0 }));
  assert.match(none, /First pass no result yet \(0 code builds decided, 2 pending\)/);
  assert.match(none, /No first-try failures\./);
  assert.match(card(ok({ causeCount: 7 })), /\+5 more causes/);
});

test('cause text is escaped, and other workers get no report block', () => {
  assert.doesNotMatch(card(ok({ topCauses: [{ cause: '<img src=x>', count: 1 }] })), /<img/);
  assert.doesNotMatch(section({ scout: { configured: true, name: 'scout' } }), /po-worker-report/);
});

// The investigation lines (payload.investigation): the switch beside the badge and the per-model counts, one column.
const withInv = (investigation) => section({ yield: { configured: true, name: 'yield', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], report: ok(), investigation } });

test('a dry run shows the dry-run switch and says it takes no action, with the counts of each model', () => {
  const html = withInv({ state: 'ok', mode: 'dry-run', models: [{ model: 'ornith:35b', closedAlone: 0, failed: 1 }, { model: 'big-model', closedAlone: 3, failed: 2 }] });
  assert.match(html, /<strong>Investigation<\/strong> <span class="badge warn">dry-run<\/span> takes no action: it only records what it would escalate/);
  assert.match(html, /ornith:35b: 0 closed alone, 1 failed/);
  assert.match(html, /big-model: 3 closed alone, 2 failed/);
  assert.match(html, /<span class="badge ok" title="Live[^>]*>live<\/span>/, 'the worker badge is still the ledger mode');
});

test('on and off, a mode that was not recorded, a missing state and an unreadable one', () => {
  assert.match(withInv({ state: 'ok', mode: 'on', models: [] }), /badge ok">on<\/span> is acting/);
  assert.match(withInv({ state: 'ok', mode: 'off', models: [] }), /badge warn">off<\/span> is switched off/);
  const unknown = withInv({ state: 'ok', mode: null, models: [] });
  assert.match(unknown, /mode not recorded/);
  assert.doesNotMatch(unknown, /takes no action|is acting/);
  assert.doesNotMatch(withInv({ state: 'missing' }), /po-worker-investigation/);
  assert.match(withInv({ state: 'unreadable' }), /investigation unreadable/);
});

test('model names are escaped, and a card without the field shows no investigation block', () => {
  assert.doesNotMatch(withInv({ state: 'ok', mode: 'on', models: [{ model: '<img src=x>', closedAlone: 1, failed: 0 }] }), /<img/);
  assert.doesNotMatch(card(ok()), /po-worker-investigation/);
});

// The failures by stop facts (payload.report.topGroups): one tap-open row per group, only when the report has the groups.
const groups = [{ key: 'blocked | after review-started | draft implemented | REJECT', count: 12, taskIds: ['t1', 't2'] }, { key: 'needs-clarification | after plan-rejected', count: 3, taskIds: ['u1', 'u2', 'u3'] }];

test('the card lists the groups largest first, each a row that opens on tap to its task ids', () => {
  const html = card(ok({ hasGroups: true, topGroups: groups, groupCount: 2 }));
  assert.match(html, /First-try failures by stop facts \(tap a row for its task ids\)/);
  assert.match(html, /<details[^>]*><summary[^>]*>12 × blocked \| after review-started \| draft implemented \| REJECT<\/summary><div[^>]*>t1, t2 \+10 more \(yield-report\.json has all\)<\/div><\/details>/);
  assert.ok(html.indexOf('12 × blocked') < html.indexOf('3 × needs-clarification'));
  assert.match(html, /<details[^>]*><summary[^>]*>3 × needs-clarification[^<]*<\/summary><div[^>]*>u1, u2, u3<\/div>/, 'no "more" note when every id is shown');
  assert.doesNotMatch(html, /more groups/);
});

test('groups beyond the shown ones are counted, an old report has no group block, and an empty one says so', () => {
  assert.match(card(ok({ hasGroups: true, topGroups: groups, groupCount: 9 })), /\+7 more groups/);
  assert.doesNotMatch(card(ok()), /stop facts|<details|more groups/);
  assert.doesNotMatch(card(ok({ hasGroups: false, topGroups: groups, groupCount: 2 })), /stop facts|<details|more groups/, 'groups are shown only when the report has the groups field');
  assert.match(card(ok({ hasGroups: true, topGroups: [], groupCount: 0 })), /No first-try failures to group\./);
});

test('group text is escaped and a one-column layout is kept', () => {
  const html = card(ok({ hasGroups: true, topGroups: [{ key: '<img src=x>', count: 1, taskIds: ['<b>'] }], groupCount: 1 }));
  assert.doesNotMatch(html, /<img|<b>/);
  assert.match(html, /overflow-wrap:anywhere/);
});

const scored = [
  { cause: 'c1', verdict: 'task text names what does not exist', passed: 3, ran: 4, state: 'stays in tuning', taskIds: ['t1', 't2'],
    problems: [{ check: 'group', state: 'failed', why: '0 of 2 other answered records of the group give this answer' }, { check: 'replay', state: 'not run', why: null }] },
  { cause: 'c2', verdict: 'model limit', passed: 5, ran: 5, state: 'filed', taskIds: ['u1'], problems: [] },
];

test('the card shows the owner line, then a row per scored cause with its score and state, opening on tap to its failed checks and record ids', () => {
  const html = card(ok({ hasScores: true, topScores: scored, scoreCount: 2, scoreDropped: 0, scoreLine: { share: 0.8, checks: 3 } }));
  assert.match(html, /Answer scores\. Line: 80% of at least 3 checks/);
  assert.match(html, /<summary class="meta" style="overflow-wrap:anywhere;cursor:pointer">model limit/);
  assert.match(html, /<details[^>]*><summary[^>]*>task text names what does not exist · 3 of 4 checks · stays in tuning<\/summary><div[^>]*>failed: group — 0 of 2 other answered records of the group give this answer<\/div><div[^>]*>not run: replay<\/div><div[^>]*>t1, t2<\/div><\/details>/);
  assert.match(html, /<details[^>]*><summary[^>]*>model limit · 5 of 5 checks · filed<\/summary><div[^>]*>u1<\/div><\/details>/);
  assert.ok(html.indexOf('3 of 4 checks') < html.indexOf('5 of 5 checks'), 'the report order is kept');
  assert.doesNotMatch(html, /No score yet|more scored causes|could not be read|undefined|NaN/);
});

test('with no line set the card says so; without scores it says no score yet; an empty list says no scored cause yet', () => {
  assert.match(card(ok({ hasScores: true, topScores: scored, scoreCount: 2, scoreLine: null })), /Answer scores\. Line not set/);
  assert.match(card(ok({ hasScores: true, topScores: scored, scoreCount: 2, scoreLine: { share: 'x', checks: 3 } })), /Line not set/, 'a line that is not numbers is not shown');
  assert.match(card(ok({ hasScores: true, topScores: scored, scoreCount: 2, scoreLine: { share: 0.8, checks: 'x' } })), /Line not set/);
  assert.match(card(ok({ hasScores: true, topScores: scored, scoreCount: 2, scoreLine: { share: 0.57, checks: 3 } })), /Line: 57% of at least 3 checks/, 'a share is shown rounded');
  for (const r of [ok(), ok({ hasScores: false, topScores: scored, scoreCount: 2 })]) {
    const html = card(r);
    assert.match(html, /No score yet\./);
    assert.doesNotMatch(html, /Answer scores|checks · /, 'scores are shown only when the report has the scores field');
  }
  assert.match(card(ok({ hasScores: true, topScores: [], scoreCount: 0 })), /Answer scores\. Line not set.*No scored cause yet\./s);
});

test('scored causes beyond the shown ones and unreadable entries are counted', () => {
  const html = card(ok({ hasScores: true, topScores: scored, scoreCount: 9, scoreDropped: 2, scoreLine: null }));
  assert.match(html, /\+7 more scored causes/);
  assert.match(html, /2 score entries could not be read/);
  assert.doesNotMatch(card(ok({ hasScores: true, topScores: scored, scoreCount: 2, scoreDropped: 0 })), /more scored causes|could not be read/);
  assert.match(card(ok({ hasScores: true, topScores: scored, scoreCount: 3 })), /\+1 more scored causes/);
  const both = card(ok({ hasGroups: true, topGroups: groups, groupCount: 2, hasScores: true, topScores: scored, scoreCount: 2 }));
  assert.ok(both.indexOf('stop facts') < both.indexOf('Answer scores') && both.indexOf('Answer scores') < both.lastIndexOf('stopped records would pass now'), 'the scores follow the groups and come before the counts');
});

test('score text is escaped and the rows keep one column that wraps', () => {
  const html = card(ok({ hasScores: true, scoreCount: 1, scoreLine: null, topScores: [{ cause: '<i>', verdict: '<img src=x>', passed: 1, ran: 2, state: '<b>', taskIds: ['<u>'],
    problems: [{ check: '<s>', state: '<em>', why: '<script>' }] }] }));
  assert.doesNotMatch(html, /<img|<b>|<u>|<s>|<script|<i>|<em>/);
  assert.ok((html.match(/overflow-wrap:anywhere/g) || []).length >= 8);
  assert.doesNotMatch(html, /white-space:\s*nowrap|min-width|width:\s*\d{3,}px/, 'nothing forces a width wider than the card');
});
