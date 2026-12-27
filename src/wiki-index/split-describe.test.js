'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { describeLongFile, splitPieces } = require('./split-describe.js');

// A long fake source: a header comment, then n top-level functions with distinct names.
function makeSource(n) {
  const parts = ['// header comment'];
  for (let i = 0; i < n; i += 1) parts.push(`function fn${i}(x) {`, `  return x + ${i};`, '}', '');
  return parts.join('\n');
}

// Each call answers with its own index, so the combined description shows the order.
function stub() {
  const prompts = [];
  const call = async (opts) => {
    prompts.push(opts.prompt);
    return { response: `answer-${prompts.length - 1}` };
  };
  return { call, prompts };
}

test('every piece of a long file is sent exactly once and combined into one description in order', async () => {
  const text = makeSource(3);
  const pieces = splitPieces(text, 50);
  assert.strictEqual(pieces.map((p) => p.text).join('\n'), text, 'the pieces rebuild the input exactly');
  const { call, prompts } = stub();
  const out = await describeLongFile('big.js', text, { call, blockLines: 50 });
  assert.strictEqual(out.pieceCount, pieces.length);
  assert.strictEqual(prompts.length, pieces.length, 'one call per piece');
  for (const piece of pieces) {
    assert.strictEqual(prompts.filter((p) => p.includes(piece.text)).length, 1, `piece at line ${piece.start} sent once`);
  }
  assert.strictEqual(out.description, 'answer-0 answer-1 answer-2 answer-3');
  assert.deepStrictEqual(out.degeneratePieces, []);
});

test('a file with no top-level function is cut into fixed blocks with no content dropped', async () => {
  const text = 'a\nb\nc\nd\ne\nf\ng';
  const pieces = splitPieces(text, 3);
  assert.deepStrictEqual(pieces.map((p) => p.text), ['a\nb\nc', 'd\ne\nf', 'g']);
  assert.strictEqual(pieces.map((p) => p.text).join('\n'), text);
  const { call, prompts } = stub();
  const out = await describeLongFile('flat.txt', text, { call, blockLines: 3 });
  assert.strictEqual(prompts.length, 3);
  assert.strictEqual(out.description, 'answer-0 answer-1 answer-2');
});

test('a rejected call propagates its error and stops the run', async () => {
  let calls = 0;
  const call = async () => { calls += 1; throw new Error('boom'); };
  await assert.rejects(describeLongFile('big.js', makeSource(3), { call, blockLines: 50 }), /boom/);
  assert.strictEqual(calls, 1);
});

test('a piece the model flags as degenerate is reported, not merged silently', async () => {
  let n = 0;
  const call = async () => {
    n += 1;
    return n === 2 ? { response: 'bad', degenerate: 'truncated' } : { response: `answer-${n - 1}` };
  };
  const out = await describeLongFile('big.js', makeSource(3), { call, blockLines: 50 });
  assert.deepStrictEqual(out.degeneratePieces, [1]);
});

test('a missing call or a bad blockLines is refused before anything is sent', async () => {
  await assert.rejects(describeLongFile('big.js', 'x', { blockLines: 5 }), TypeError);
  await assert.rejects(describeLongFile('big.js', 'x', { call: async () => ({ response: 'x' }), blockLines: 0 }), TypeError);
});

test('the module never loads the model client or the banned call settings', () => {
  const src = fs.readFileSync(path.join(__dirname, 'split-describe.js'), 'utf8');
  assert.doesNotMatch(src, /local-client/);
  const banned = ['time' + 'out', 'num' + '_ctx', 'keep' + '_alive', '/api/' + 'generate', '/api/' + 'chat'];
  for (const b of banned) assert.strictEqual(src.includes(b), false, b);
});
