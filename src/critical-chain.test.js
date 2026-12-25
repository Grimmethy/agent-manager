const test = require('node:test');
const assert = require('node:assert/strict');
const { replacedById, resolveChainEnd } = require('./critical-chain.js');

test('replacedById returns the taskId of a replaced-by link', () => {
  const rec = { links: [{ kind: 'replaces', taskId: 'X' }, { kind: 'replaced-by', taskId: 'Y' }] };
  assert.equal(replacedById(rec), 'Y');
});

test('replacedById returns null without a replaced-by link or links array', () => {
  assert.equal(replacedById({ links: [{ kind: 'repaired-by', taskId: 'Z' }] }), null);
  assert.equal(replacedById({ id: 'A' }), null);
  assert.equal(replacedById(null), null);
});

function world(map) {
  return {
    load: (id) => map[id],
    finished: (rec) => rec.done === true,
  };
}

test('resolveChainEnd returns finished for a chain of three ending in a finished record', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [{ kind: 'replaced-by', taskId: 'C' }] },
    C: { done: true },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'finished', openId: null });
});

test('resolveChainEnd returns open with the unfinished id', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'open', openId: 'B' });
});

test('resolveChainEnd returns missing when a link points at an absent record', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'GONE' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'missing', openId: 'GONE' });
});

test('resolveChainEnd returns loop when the walk revisits an id', () => {
  const w = world({
    A: { links: [{ kind: 'replaced-by', taskId: 'B' }] },
    B: { links: [{ kind: 'replaced-by', taskId: 'A' }] },
  });
  assert.deepEqual(resolveChainEnd('A', w.load, w.finished), { status: 'loop', openId: 'A' });
});
