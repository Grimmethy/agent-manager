'use strict';
// Run: node --test python/dashboard/static/js/workers-tab-patch.test.js
// Loads the REAL workers-tab.js into a fresh vm context with stubbed fetch, document and
// renderWorkerCard, then checks that patchWorkerCards swaps only the named card nodes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');

// A fake .worker-card node. replaceWith swaps it out of the owning cards array.
function makeCardNode(cards, id, html) {
  const node = {
    dataset: { instanceId: id },
    html,
    replaceWith(next) {
      const i = cards.indexOf(node);
      if (i >= 0) cards[i] = next;
    },
  };
  return node;
}

// A fake #main element holding one card per id, with a querySelector that understands
// the data-instance-id attribute selector patchWorkerCards builds.
function makeDom(ids) {
  const cards = [];
  for (const id of ids) {
    cards.push(makeCardNode(cards, id, `<div class="worker-card" data-instance-id="${id}">old ${id}</div>`));
  }
  return {
    cards,
    querySelector(sel) {
      const m = /data-instance-id="([^"]+)"/.exec(sel);
      if (!m) return null;
      return cards.find((c) => c.dataset.instanceId === m[1]) || null;
    },
  };
}

// The detached <div> that patchWorkerCards parses new card markup into.
function makeTmp() {
  return {
    _first: null,
    set innerHTML(html) {
      const m = /data-instance-id="([^"]+)"/.exec(html);
      this._first = m ? makeCardNode([], m[1], html) : null;
    },
    get firstElementChild() {
      return this._first;
    },
  };
}

function setup({ instances, main, fetchImpl, renderWorkerCardStub }) {
  const logs = { warn: [], error: [] };
  const renderCalls = [];
  const fetchCalls = [];
  const sandbox = {
    console: {
      log() {},
      info() {},
      warn: (...a) => logs.warn.push(a),
      error: (...a) => logs.error.push(a),
    },
    window: { scrollY: 0, scrollTo() {} },
    document: {
      getElementById: (id) => (id === 'main' ? main : null),
      createElement: () => makeTmp(),
    },
    fetchJson: async (url) => {
      fetchCalls.push(url);
      const r = await fetchImpl(url);
      return r.json();
    },
    escapeAttr: (s) => String(s).replace(/"/g, '&quot;'),
    canAssignTask: () => false,
    workerAssignableState: () => ({ items: [], failed: false, loading: false }),
    toggleWorkerExpand: () => {},
    __stubs: {
      renderWorkers: (isPoll) => { renderCalls.push(isPoll); },
      renderWorkerCard: renderWorkerCardStub,
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SRC, ctx, { filename: 'workers-tab.js' });
  // The file's own function declarations shadow the sandbox properties, so point the two
  // names patchWorkerCards depends on at the stubs, and seed the context it reads.
  vm.runInContext(
    'renderWorkers = __stubs.renderWorkers; renderWorkerCard = __stubs.renderWorkerCard;' +
    'lastWorkersCtx = { workerModels: {}, overrides: {}, selectedWorkerTaskType: {}, gpuSessionActive: false,' +
    ' costByInstance: {}, pendingWorkerAssign: {}, expandedWorkerId: null, recentTasks: null };',
    ctx,
  );
  return { ctx, logs, renderCalls, fetchCalls, instances };
}

function okFetch(instances) {
  return async () => ({ json: async () => instances });
}

const freshCard = (inst) =>
  `<div class="worker-card" data-instance-id="${inst.instanceId}">NEW ${inst.instanceId}</div>`;

test('replaces only the named card; the sibling card node is strictly identical', async () => {
  const instances = [{ instanceId: 'worker1' }, { instanceId: 'worker2' }];
  const main = makeDom(['worker1', 'worker2']);
  const sibling = main.cards[1];
  const { ctx } = setup({ instances, main, fetchImpl: okFetch(instances), renderWorkerCardStub: freshCard });
  await vm.runInContext('patchWorkerCards(["worker1"])', ctx);
  assert.strictEqual(main.cards[1], sibling);
  assert.match(main.cards[0].html, /NEW worker1/);
  assert.equal(main.cards[0].dataset.instanceId, 'worker1');
});

test('fetches /api/instances exactly once for a list of several ids', async () => {
  const instances = [{ instanceId: 'a' }, { instanceId: 'b' }, { instanceId: 'c' }];
  const main = makeDom(['a', 'b', 'c']);
  const { ctx, fetchCalls } = setup({ instances, main, fetchImpl: okFetch(instances), renderWorkerCardStub: freshCard });
  await vm.runInContext('patchWorkerCards(["a","b","c"])', ctx);
  assert.deepEqual(fetchCalls, ['/api/instances']);
  assert.match(main.cards[0].html, /NEW a/);
  assert.match(main.cards[1].html, /NEW b/);
  assert.match(main.cards[2].html, /NEW c/);
});

test('a requested id with no rendered card is logged and skipped; other cards still replaced', async () => {
  const instances = [{ instanceId: 'x' }, { instanceId: 'y' }];
  const main = makeDom(['y']); // no card node for 'x'
  const ySibling = main.cards[0];
  const { ctx, logs } = setup({ instances, main, fetchImpl: okFetch(instances), renderWorkerCardStub: freshCard });
  await vm.runInContext('patchWorkerCards(["x","y"])', ctx);
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][1]), /x/);
  assert.match(main.cards[0].html, /NEW y/);
  assert.notStrictEqual(main.cards[0], ySibling);
});

test('when the fetch fails: error is logged, cards unchanged, renderWorkers(true) called once', async () => {
  const instances = [{ instanceId: 'p' }, { instanceId: 'q' }];
  const main = makeDom(['p', 'q']);
  const before = [...main.cards];
  const failingFetch = async () => { throw new Error('network down'); };
  const { ctx, logs, renderCalls } = setup({ instances, main, fetchImpl: failingFetch, renderWorkerCardStub: freshCard });
  await vm.runInContext('patchWorkerCards(["p"])', ctx);
  assert.equal(logs.error.length, 1);
  assert.deepEqual(main.cards, before);
  assert.match(main.cards[0].html, /old p/);
  assert.deepEqual(renderCalls, [true]);
});
