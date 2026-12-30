'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { dryRunLanes } = require('./lane-health.js');

function fakeFetch(tagsModels, calls) {
  return async (url) => {
    calls.push(url);
    if (url.endsWith('/api/version')) return { ok: true, status: 200, json: async () => ({ version: '0.0.0' }) };
    if (url.endsWith('/api/tags')) return { ok: true, status: 200, json: async () => ({ models: tagsModels.map((name) => ({ name })) }) };
    throw new Error('unexpected ' + url);
  };
}

const okProbe = async () => ({ ok: true, tps: 25, totalMs: 10, error: null, loadMs: 0 });

test('dry-run: a cloud lane is skipped with no version, tags or probe call', async () => {
  const calls = [];
  let probed = 0;
  const { rows, summary } = await dryRunLanes([{ id: 'cloud-a', cloud: true, model: 'big:cloud', env: { OLLAMA_URL: 'http://h:11434' } }], {
    fetchFn: fakeFetch([], calls),
    probeFn: async () => { probed += 1; return { ok: true, tps: 1 }; },
    resident: async () => null,
  });
  assert.equal(calls.length, 0);
  assert.equal(probed, 0);
  assert.equal(rows[0].status, 'skipped');
  assert.equal(summary.skipped, 1);
});

test('dry-run: a local lane on a cloud lane URL with its model missing from tags fails, not skipped', async () => {
  const calls = [];
  const { rows, summary } = await dryRunLanes([
    { id: 'cloud-a', cloud: true, model: 'big:cloud', env: { OLLAMA_URL: 'http://h:11434' } },
    { id: 'worker', model: 'small:8b', env: { OLLAMA_URL: 'http://h:11434' } },
  ], { fetchFn: fakeFetch(['other:1b'], calls), probeFn: okProbe, resident: async () => null });
  const local = rows.find((r) => r.lane === 'worker');
  assert.equal(local.status, 'fail');
  assert.match(local.error, /not listed/);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.fail, 1);
});

test('dry-run: a healthy local lane reports tokens/s and the host record, and writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-dry-'));
  fs.writeFileSync(path.join(dir, 'lane-health.host.json'), JSON.stringify({ samples: [{ at: new Date().toISOString(), ok: true, tps: 31.5 }] }));
  const before = fs.readdirSync(dir).sort();
  const calls = [];
  const { rows, summary } = await dryRunLanes([{ id: 'worker', model: 'small:8b' }], {
    hostUrl: 'http://h:11434', hostLaneId: 'host', instancesDir: dir,
    fetchFn: fakeFetch(['small:8b'], calls), probeFn: okProbe, resident: async () => ['small:8b'],
  });
  assert.equal(rows[0].status, 'ok');
  assert.equal(rows[0].tokens_per_s, 25);
  assert.equal(rows[0].host_tokens_per_s, 31.5);
  assert.equal(summary.ok, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dry-run: a local lane with another model resident fails and runs no probe', async () => {
  const calls = [];
  let probed = 0;
  const { rows, summary } = await dryRunLanes([{ id: 'worker', model: 'small:8b' }], {
    fetchFn: fakeFetch(['small:8b'], calls),
    probeFn: async () => { probed += 1; return { ok: true, tps: 1 }; },
    resident: async () => ['big:27b'],
  });
  assert.equal(rows[0].status, 'fail');
  assert.match(rows[0].error, /different model is resident/);
  assert.equal(probed, 0);
  assert.equal(summary.fail, 1);
});

test('dry-run: a host record is ignored when hostLaneId is omitted, even if files for it exist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-dry-'));
  fs.writeFileSync(path.join(dir, 'lane-health.host.json'), JSON.stringify({ samples: [{ at: new Date().toISOString(), ok: true, tps: 31.5 }] }));
  fs.writeFileSync(path.join(dir, 'lane-health.null.json'), JSON.stringify({ samples: [{ at: new Date().toISOString(), ok: true, tps: 31.5 }] }));
  const calls = [];
  const { rows, summary } = await dryRunLanes([{ id: 'worker', model: 'small:8b' }], {
    instancesDir: dir,
    fetchFn: fakeFetch(['small:8b'], calls), probeFn: okProbe, resident: async () => ['small:8b'],
  });
  assert.equal(rows[0].status, 'ok');
  assert.equal(rows[0].host_lane, null);
  assert.equal(rows[0].host_tokens_per_s, null);
  assert.equal(summary.ok, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dry-run: a hostLaneId without instancesDir reads no host record and does not throw', async () => {
  const calls = [];
  const { rows, summary } = await dryRunLanes([{ id: 'worker', model: 'small:8b' }], {
    hostLaneId: 'host',
    fetchFn: fakeFetch(['small:8b'], calls), probeFn: okProbe, resident: async () => ['small:8b'],
  });
  assert.equal(rows[0].status, 'ok');
  assert.equal(rows[0].host_tokens_per_s, null);
  assert.equal(summary.ok, 1);
});
