// The overseer card (pipeline-ops-workers-panel.js). Run: node --test python/dashboard/static/js/pipeline-ops-workers-overseer.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const panel = () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'pipeline-ops-workers-panel.js'), 'utf8'), ctx);
  return ctx;
};

test('the card lists the four counts, one per line, with no switch button', () => {
  const html = panel().renderPipelineOpsWorkersSection({ workers: { overseer: { configured: true, parked: { archived: 2, moved: 0, retried: 3, waiting: null } } } });
  for (const text of ['archived: 2', 'moved: 0', 'retried: 3', 'waiting on you: cannot be read']) assert.ok(html.includes(text), text);
  assert.equal((html.match(/class="meta"/g) || []).length, 4);
  assert.ok(!/<button/.test(html));
});

test('no counts, no card', () => {
  assert.equal(panel().renderPipelineOpsWorkersSection({ workers: { overseer: { configured: false } } }), '');
});
