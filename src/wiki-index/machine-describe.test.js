'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describeMachine } = require('./machine-describe.js');
const { buildMachinePages } = require('./machine-pages.js');

const BODY = 'first line of the note\nsecond line of the note\nthird line of the note\n';

function setup(names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-describe-test-'));
  const rows = names.map((n) => {
    const p = path.join(dir, n);
    fs.writeFileSync(p, BODY);
    const st = fs.statSync(p);
    return { kind: 'file', path: p, size: st.size, mtimeMs: st.mtimeMs, contentsMayBeDescribed: true };
  });
  return { dir, rows };
}

const env = { OLLAMA_URL: 'http://localhost:11434' };

test('a name only file is never sent', async () => {
  const { dir, rows } = setup(['plans.md', 'passwords.txt', 'photo.png']);
  try {
    const seen = [];
    const call = async (req) => { seen.push(req.prompt); return { response: 'a note' }; };
    const r = await describeMachine({ rows, options: { call, env } });
    assert.equal(seen.length, 1);
    assert.ok(!seen.join('').includes('passwords.txt'));
    assert.ok(!seen.join('').includes('photo.png'));
    assert.equal(r.described, 1);
    assert.equal(r.waiting, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unchanged file is not asked again', async () => {
  const { dir, rows } = setup(['plans.md']);
  try {
    let n = 0;
    const call = async () => { n += 1; return { response: 'a note' }; };
    const first = await describeMachine({ rows, options: { call, env } });
    assert.equal(n, 1);
    const second = await describeMachine({ rows, options: { call, env, previous: first.lines } });
    assert.equal(n, 1);
    assert.equal(second.described, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a cloud address is refused and nothing is sent', async () => {
  const { dir, rows } = setup(['plans.md']);
  try {
    let n = 0;
    const call = async () => { n += 1; return { response: 'x' }; };
    const r = await describeMachine({ rows, options: { call, env: { OLLAMA_URL: 'https://api.anthropic.com' } } });
    assert.equal(n, 0);
    assert.equal(r.refused, true);
    assert.equal(r.described, 0);
    assert.equal(r.waiting, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('when the model call fails the row is waiting and nothing throws', async () => {
  const { dir, rows } = setup(['plans.md']);
  try {
    const call = async () => { throw new Error('ECONNREFUSED'); };
    const r = await describeMachine({ rows, options: { call, env } });
    assert.equal(r.described, 0);
    assert.equal(r.waiting, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the machine page shows the described and waiting counts', () => {
  const model = buildMachinePages([{ kind: 'dir', path: '/m', mtimeMs: 1 }], { counts: { described: 3, waiting: 2 } });
  assert.match(model.renderMachine(), /Described: 3\. Waiting: 2\./);
});
