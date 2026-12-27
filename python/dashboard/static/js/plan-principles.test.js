const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { principlesCardHtml, principlesDetailHtml } = require('./plan-principles.js');

const task = { plan: { principles: [{ id: 'P-1', answer: '<img src=x>' }, { id: 'P-4', answer: 'a file event' }] } };

test('card: one wrapping line of ids', () => {
  const html = principlesCardHtml(task);
  assert.match(html, />Principles: P-1, P-4</);
  assert.match(html, /white-space:normal/);
});

test('detail: one escaped row per principle in one column', () => {
  const html = principlesDetailHtml(task);
  assert.match(html, /flex-direction:column/);
  assert.match(html, /P-1: &lt;img src=x&gt;</);
  assert.match(html, /P-4: a file event</);
});

test('nothing is shown without principles', () => {
  for (const t of [{}, { plan: { principles: [] } }, null]) {
    assert.equal(principlesCardHtml(t), '');
    assert.equal(principlesDetailHtml(t), '');
  }
});

test('the page loads the script and the three renderers call it', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
  assert.match(read('../../templates/index.html'), /\/static\/js\/plan-principles\.js/);
  assert.match(read('queue-tab.js'), /principlesCardHtml\(t\)/);
  assert.match(read('concepts-and-adhoc-tab.js'), /principlesCardHtml\(t\)/);
  assert.match(read('task-detail-modal.js'), /principlesDetailHtml\(task\)/);
});

test('detail: a P-5 line reads "P-5: shows in <place>" as its own block in one column', () => {
  const html = principlesDetailHtml({ plan: { principles: [{ id: 'P-5', answer: 'shows in the Lanes tab, one card line' }] } });
  assert.match(html, /<div[^>]*>P-5: shows in the Lanes tab, one card line<\/div>/);
  assert.match(html, /flex-direction:column/);
  assert.doesNotMatch(html, /<table|<td|flex-direction:row|display:grid/);
});
