'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cloudDefaultContextTokens, getLanes, worker_lane_defs, laneById, laneAllowsSource, laneAllowsTask, isSlowEndpoint, isSlowLane, gpuSlugFromName } = require('./lanes.js');

// A throwaway registry file; returns the env that points getLanes at it. Never reads the real <repo>/lanes.json.
function withRegistry(content, base = { AGENT_MANAGER_LOCAL_GPU: '3090' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanes-test-'));
  const file = path.join(dir, 'lanes.json');
  if (content !== null) fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return { ...base, AGENT_MANAGER_LANES_PATH: file };
}

const RX580 = { gpu: 'rx580', ollamaUrl: 'http://100.96.112.78:11434', model: 'qwen3-vl:8b-instruct' };
const noRegistry = { AGENT_MANAGER_LANES_PATH: path.join(os.tmpdir(), 'lanes-test-does-not-exist.json') };

test('profession: a slug value is carried onto the lane object', () => {
  const lanes = getLanes(withRegistry([{ ...RX580, profession: 'gpu-hosts' }]));
  assert.equal(lanes[1].profession, 'gpu-hosts');
});

test('profession: an absent field gives an undefined profession and the lane is not rejected', () => {
  const lanes = getLanes(withRegistry([RX580]));
  assert.equal(lanes.length, 2);
  assert.equal(lanes[1].profession, undefined);
});

test('profession: a non-slug or non-string value drops that entry with a warning; a valid sibling survives', () => {
  const seen = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => { seen.push(String(chunk)); return true; };
  let lanes;
  try {
    lanes = getLanes(withRegistry([{ ...RX580, profession: 'Bad Slug' }, { ...RX580, gpu: 'p2', profession: 5 }]));
  } finally {
    process.stderr.write = realWrite;
  }
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090']);
  assert.ok(seen.some((m) => m.includes('profession must be a slug')), 'a warning names the profession rule');
});

test('worker_lane_defs: returns lane definitions in definition order, each with its profession field', () => {
  const defs = worker_lane_defs(withRegistry([
    { ...RX580, profession: 'gpu-hosts' },
    { gpu: 'p40', ollamaUrl: 'http://100.96.112.79:11434', model: 'm:27b', profession: 'big-models' },
  ]));
  assert.deepEqual(defs.map((l) => l.id), ['worker-3090', 'worker-rx580', 'worker-p40']);
  assert.deepEqual(defs.map((l) => l.profession), [undefined, 'gpu-hosts', 'big-models']);
});

test('gpuSlugFromName: last digit-bearing token, lowercased', () => {
  assert.equal(gpuSlugFromName('NVIDIA GeForce RTX 3090'), '3090');
  assert.equal(gpuSlugFromName('Tesla P40'), 'p40');
  assert.equal(gpuSlugFromName('NVIDIA A100-SXM4-80GB'), 'a100sxm480gb');
  assert.equal(gpuSlugFromName(''), '');
  assert.equal(gpuSlugFromName('Some GPU'), '');
});

test('local lane is named for AGENT_MANAGER_LOCAL_GPU; no P40 vars, no registry -> exactly one lane', () => {
  const lanes = getLanes({ ...noRegistry, AGENT_MANAGER_LOCAL_GPU: '3090' });
  assert.deepEqual(lanes, [{ id: 'worker-3090', gpu: '3090', env: {}, local: true, slow: false, numCtx: null, numBatch: null, reviewer: true, reviewerId: 'reviewer', preempt: 'always', taskClasses: null, model: null, tier: null, reserve: 'auto' }]);
});

test('both P40 vars set -> second lane worker-p40 carrying its own Ollama env, never preempted', () => {
  const lanes = getLanes({ ...noRegistry, AGENT_MANAGER_LOCAL_GPU: 'RTX 3090', AGENT_MANAGER_P40_OLLAMA_URL: 'http://vm:11434', AGENT_MANAGER_P40_MODEL: 'm:27b' });
  assert.deepEqual(lanes.map((l) => l.id), ['worker-rtx3090', 'worker-p40']);
  assert.deepEqual(lanes[1].env, { OLLAMA_URL: 'http://vm:11434', LOCAL_MODEL: 'm:27b', AGENT_MANAGER_GPU_YIELD_APPS: '' });
  assert.equal(lanes[1].preempt, 'never');
  assert.equal(lanes[1].local, false);
  assert.equal(lanes[1].slow, true, 'the P40 is the model slow lane');
  assert.equal(lanes[1].taskClasses, null);
});

test('only one P40 var set -> no P40 lane (matches the old launch.sh gate)', () => {
  assert.equal(getLanes({ ...noRegistry, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_OLLAMA_URL: 'http://vm:11434' }).length, 1);
  assert.equal(getLanes({ ...noRegistry, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_MODEL: 'm' }).length, 1);
});

test('laneById finds a lane, null for a legacy/unknown id', () => {
  const env = { ...noRegistry, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_OLLAMA_URL: 'u:1', AGENT_MANAGER_P40_MODEL: 'm' };
  assert.equal(laneById('worker-p40', env).gpu, 'p40');
  assert.equal(laneById('worker-reasoning', env), null);
  assert.equal(laneById('worker-1', env), null);
});

test('registry: one entry adds a lane with the full env, defaults id/preempt, claims any task', () => {
  const lanes = getLanes(withRegistry([RX580]));
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-rx580']);
  assert.deepEqual(lanes[1], {
    id: 'worker-rx580', gpu: 'rx580', local: false, slow: false, numCtx: null, numBatch: null, reviewer: false, reviewerId: 'reviewer-rx580', preempt: 'never', taskClasses: null, projects: null, raisedFromPrefix: null, model: 'qwen3-vl:8b-instruct', tier: 8, reserve: 'auto',
    env: { OLLAMA_URL: 'http://100.96.112.78:11434', LOCAL_MODEL: 'qwen3-vl:8b-instruct', AGENT_MANAGER_GPU_YIELD_APPS: '' },
  });
});

test('registry accepts {"lanes": [...]} as well as a bare array', () => {
  assert.deepEqual(getLanes(withRegistry({ lanes: [RX580] })).map((l) => l.id), ['worker-3090', 'worker-rx580']);
});

test('registry order is lane order after the host (and the legacy P40) lane', () => {
  const env = withRegistry([RX580, { gpu: 'a770', ollamaUrl: 'http://b:11434', model: 'm' }], {
    AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_OLLAMA_URL: 'http://p:11434', AGENT_MANAGER_P40_MODEL: 'x' });
  assert.deepEqual(getLanes(env).map((l) => l.id), ['worker-3090', 'worker-p40', 'worker-rx580', 'worker-a770']);
});

test('registry taskClasses is a de-duplicated allowlist; laneAllowsSource enforces it and fails closed', () => {
  const lane = getLanes(withRegistry([{ ...RX580, taskClasses: ['brain_dump_sort', ' change_review ', 'brain_dump_sort'] }]))[1];
  assert.deepEqual(lane.taskClasses, ['brain_dump_sort', 'change_review']);
  assert.equal(laneAllowsSource(lane, 'brain_dump_sort'), true);
  assert.equal(laneAllowsSource(lane, 'adhoc'), false);
  assert.equal(laneAllowsSource(lane, undefined), false, 'an unresolvable source never matches a restricted lane');
  assert.equal(laneAllowsSource(getLanes(noRegistry)[0], 'adhoc'), true, 'no allowlist = claims anything');
  assert.equal(laneAllowsSource(null, 'adhoc'), true, 'a non-lane instance (reviewer, watchdog) is unrestricted');
});

test('registry: an empty taskClasses list is a misconfiguration and drops the lane (never "claims nothing", never "claims everything")', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, taskClasses: [] }])).map((l) => l.id), ['worker-3090']);
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, taskClasses: 'brain_dump_sort' }])).map((l) => l.id), ['worker-3090']);
});

test('registry: enabled:false keeps the entry on file but launches nothing', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, enabled: false }])).map((l) => l.id), ['worker-3090']);
});

test('registry: invalid entries are dropped, valid siblings survive (fail closed per entry)', () => {
  const lanes = getLanes(withRegistry([
    { gpu: 'bad1', model: 'm' },                                                  // no url
    { gpu: 'bad2', ollamaUrl: 'ftp://x', model: 'm' },                            // not http(s)
    { gpu: 'bad3', ollamaUrl: 'http://x:1' },                                     // no model
    { gpu: 'bad4', ollamaUrl: 'http://x:2', model: 'm', preempt: 'sometimes' },   // bad preempt
    { gpu: 'bad5', ollamaUrl: 'http://x:3', model: 'm', id: 'lane five' },        // bad id
    { ollamaUrl: 'http://x:4', model: 'm' },                                      // no gpu
    'not an object',
    RX580,
  ]));
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-rx580']);
});

test('registry: a missing file adds nothing; an unreadable/garbage file adds nothing and never throws', () => {
  assert.equal(getLanes(withRegistry(null)).length, 1);
  assert.equal(getLanes(withRegistry('{ this is not json')).length, 1);
  assert.equal(getLanes(withRegistry('{"lanes": "nope"}')).length, 1);
  assert.equal(getLanes(withRegistry('"just a string"')).length, 1);
});

test('registry: an entry with an earlier lane\'s id replaces it (P40 can be re-declared in the file); the host lane is never replaced', () => {
  const env = withRegistry(
    [{ id: 'worker-p40', gpu: 'p40', ollamaUrl: 'http://newvm:11434', model: 'new:model', preempt: 'age-gated' },
     { id: 'worker-3090', gpu: '3090', ollamaUrl: 'http://evil:11434', model: 'evil' }],
    { AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_OLLAMA_URL: 'http://oldvm:11434', AGENT_MANAGER_P40_MODEL: 'old' });
  const lanes = getLanes(env);
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-p40']);
  assert.deepEqual(lanes[0].env, {}, 'host lane untouched');
  assert.equal(lanes[1].env.OLLAMA_URL, 'http://newvm:11434');
  assert.equal(lanes[1].preempt, 'age-gated');
});

test('registry: duplicate ids and two lanes on one Ollama endpoint never double-book a GPU', () => {
  const dupId = getLanes(withRegistry([RX580, { ...RX580, ollamaUrl: 'http://other:11434' }]));
  assert.deepEqual(dupId.map((l) => l.id), ['worker-3090', 'worker-rx580']);
  assert.equal(dupId[1].env.OLLAMA_URL, 'http://other:11434', 'a later entry with the same id replaces the earlier one');
  const sameUrl = getLanes(withRegistry([RX580, { gpu: 'clone', ollamaUrl: RX580.ollamaUrl, model: 'm' }]));
  assert.deepEqual(sameUrl.map((l) => l.id), ['worker-3090', 'worker-rx580'], 'the second lane on the same endpoint is refused');
});

test('CLI: --ids and --env print the registry lane for launch.sh', () => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, ...withRegistry([RX580]) };
  const ids = execFileSync('node', [path.join(__dirname, 'lanes.js'), '--ids'], { env, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(ids, ['worker-3090', 'worker-rx580']);
  const lines = execFileSync('node', [path.join(__dirname, 'lanes.js'), '--env', 'worker-rx580'], { env, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(lines, ['OLLAMA_URL=http://100.96.112.78:11434', 'LOCAL_MODEL=qwen3-vl:8b-instruct', 'AGENT_MANAGER_GPU_YIELD_APPS=', 'LANE_TASK_CLASSES=', 'LANE_PROJECTS=', 'LANE_RAISED_FROM_PREFIX=', 'LANE_REVIEWS=']);
});

// --validate: the CLI and validateLanesFile (src/lanes.js). Fixtures are in test/fixtures; every run is isolated from the live registry.
const LANES_JS = path.join(__dirname, 'lanes.js');
const FIXTURE = (name) => path.join(__dirname, '..', 'test', 'fixtures', name);
function runValidate(file) {
  const { spawnSync } = require('node:child_process');
  return spawnSync(process.execPath, [LANES_JS, '--validate', file], { env: { ...process.env, ...noRegistry, AGENT_MANAGER_LOCAL_GPU: '3090' }, encoding: 'utf8' });
}

test('--validate: the valid fixture exits 0 and every entry is accepted', () => {
  const r = runValidate(FIXTURE('lanes-valid.json'));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.entries.length, 2);
  assert.ok(out.entries.every((e) => e.accept === true));
});

test('--validate: the colliding fixture exits non-zero; the shared ollamaUrl is refused and the replacing id is flagged', () => {
  const r = runValidate(FIXTURE('lanes-colliding.json'));
  assert.notEqual(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.entries[1].accept, false);
  assert.ok(out.entries[1].reason.includes('ollamaUrl'));
  assert.ok(out.entries[1].reason.includes('http://10.0.0.1:11434'));
  assert.equal(out.entries[2].accept, true);
  assert.equal(out.entries[2].replaces, true, 'worker-rx580 replaces the earlier rx580 lane');
});

test('--validate: a missing file and a non-JSON file exit non-zero with a file-level error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanes-test-'));
  const missing = runValidate(path.join(dir, 'nope.json'));
  assert.notEqual(missing.status, 0);
  assert.equal(JSON.parse(missing.stdout).error, 'file not found');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{ not json');
  const nonJson = runValidate(bad);
  assert.notEqual(nonJson.status, 0);
  assert.ok(JSON.parse(nonJson.stdout).error.startsWith('not valid JSON'));
});

test('validateLanesFile: a rejected entry is accept:false with the reason laneFromEntry gave; a valid sibling is still accepted', () => {
  const { validateLanesFile } = require('./lanes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanes-test-'));
  const file = path.join(dir, 'lanes.json');
  fs.writeFileSync(file, JSON.stringify([{ gpu: 'bad1', model: 'm' }, RX580]));
  const res = validateLanesFile(file);
  assert.equal(res.error, undefined);
  assert.equal(res.entries[0].accept, false);
  assert.ok(res.entries[0].reason.includes('ollamaUrl'));
  assert.equal(res.entries[1].accept, true);
  assert.equal(res.entries[1].replaces, undefined);
});

test('--validate: a top level that is neither an array nor {"lanes": [...]} is a file-level error and exits 1', () => {
  const r = runValidate(FIXTURE('lanes-not-a-list.json'));
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.ok(out.error.startsWith('not a JSON array of lanes'));
  assert.deepEqual(out.entries, []);
});

test('--validate: a disabled entry sharing a URL is accepted with the disabled reason; the enabled entry on that URL is still accepted', () => {
  const r = runValidate(FIXTURE('lanes-disabled-shares-url.json'));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.entries[0].accept, true);
  assert.equal(out.entries[0].reason, 'disabled, launches nothing');
  assert.equal(out.entries[1].accept, true);
  assert.equal(out.entries[1].replaces, undefined);
});

test('validateLanesFile: a replaced lane frees its old URL; a repeat of the same id and URL is accepted; a replacement onto a new URL frees the old one', () => {
  const { validateLanesFile } = require('./lanes.js');
  const res = validateLanesFile(FIXTURE('lanes-replace-frees-url.json'));
  assert.equal(res.error, undefined);
  assert.deepEqual(res.entries.map((e) => e.accept), [true, true, true, true]);
  assert.equal(res.entries[0].replaces, undefined);
  assert.equal(res.entries[1].replaces, true, 'same id, same URL is a replacement, not a collision');
  assert.equal(res.entries[2].replaces, true);
  assert.equal(res.entries[3].replaces, undefined, 'worker-y claims the URL the replaced lane freed');
});

test('slow: a registry lane may be marked slow (true/false only); the P40 always is; the host never is', () => {
  const env = withRegistry([{ ...RX580, slow: true }, { gpu: 'a770', ollamaUrl: 'http://b:11434', model: 'm', slow: 'yes' }]);
  const lanes = getLanes(env);
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-rx580'], 'a non-boolean slow drops that entry');
  assert.equal(lanes[0].slow, false);
  assert.equal(lanes[1].slow, true);
});

test('isSlowEndpoint / isSlowLane: keyed off the lane definition (endpoint for the clients, lane id for the watchdog)', () => {
  const env = withRegistry([{ ...RX580, slow: true }, { gpu: 'a770', ollamaUrl: 'http://b:11434', model: 'm' }], {
    AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_OLLAMA_URL: 'http://p:11434', AGENT_MANAGER_P40_MODEL: 'x' });
  assert.equal(isSlowEndpoint('http://100.96.112.78:11434', env), true);
  assert.equal(isSlowEndpoint('http://p:11434', env), true, 'the P40 endpoint');
  assert.equal(isSlowEndpoint('http://b:11434', env), false, 'a registry lane that is not slow');
  assert.equal(isSlowEndpoint('http://localhost:11434', env), false);
  assert.equal(isSlowEndpoint('', env), false);
  assert.equal(isSlowLane('worker-rx580', env), true);
  assert.equal(isSlowLane('worker-a770', env), false);
  assert.equal(isSlowLane('worker-3090', env), false);
  assert.equal(isSlowLane('worker-p40', { ...noRegistry, AGENT_MANAGER_LOCAL_GPU: '3090' }), true, 'worker-p40 keeps the long threshold even when its lane is not configured');
});

test('numCtx: a whole number 2048..131072 becomes AGENT_MANAGER_LANE_NUM_CTX in that lane\'s env only; anything else drops the entry', () => {
  const lanes = getLanes(withRegistry([{ ...RX580, numCtx: 16384 }]));
  assert.equal(lanes[1].numCtx, 16384);
  assert.equal(lanes[1].env.AGENT_MANAGER_LANE_NUM_CTX, '16384');
  assert.equal(lanes[0].env.AGENT_MANAGER_LANE_NUM_CTX, undefined, 'the host lane keeps the default pin');
  for (const bad of [1024, 200000, 8192.5, '16384', true]) {
    assert.deepEqual(getLanes(withRegistry([{ ...RX580, numCtx: bad }])).map((l) => l.id), ['worker-3090'], `numCtx ${JSON.stringify(bad)} is invalid`);
  }
  assert.equal(getLanes(withRegistry([RX580]))[1].env.AGENT_MANAGER_LANE_NUM_CTX, undefined, 'no numCtx = no override');
});

test('tier comes from the model tag, can be overridden, and reserve is validated', () => {
  assert.equal(getLanes(withRegistry([RX580]))[1].tier, 8);
  assert.equal(getLanes(withRegistry([{ ...RX580, model: 'custom-tag', tier: 7 }]))[1].tier, 7);
  assert.equal(getLanes(withRegistry([{ ...RX580, model: 'custom-tag' }]))[1].tier, null);
  assert.equal(getLanes(withRegistry([{ ...RX580, reserve: false }]))[1].reserve, false);
  assert.equal(getLanes(withRegistry([{ ...RX580, reserve: 'always' }]))[1].reserve, 'always');
  assert.equal(getLanes(withRegistry([{ ...RX580, reserve: 'sometimes' }])).length, 1, 'bad reserve fails closed');
  assert.equal(getLanes(withRegistry([{ ...RX580, tier: -1 }])).length, 1, 'bad tier fails closed');
});

test('host lane tier: from AGENT_MANAGER_HOST_LOCAL_MODEL, else LOCAL_MODEL only inside the host lane itself, else unknown', () => {
  const host = (env) => getLanes({ ...env, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: '/nonexistent/lanes.json' })[0].tier;
  assert.equal(host({ AGENT_MANAGER_HOST_LOCAL_MODEL: 'x:27b', LOCAL_MODEL: 'y:8b' }), 27);
  assert.equal(host({ LOCAL_MODEL: 'x:27b' }), 27);
  assert.equal(host({ LOCAL_MODEL: 'y:8b', AGENT_MANAGER_INSTANCE_ID: 'worker-rx580' }), null);
  assert.equal(host({}), null);
});

test('numBatch: validated, exported as AGENT_MANAGER_LANE_NUM_BATCH in that lane env only', () => {
  const lanes = getLanes(withRegistry([{ ...RX580, numBatch: 1024 }]));
  assert.equal(lanes[1].numBatch, 1024);
  assert.equal(lanes[1].env.AGENT_MANAGER_LANE_NUM_BATCH, '1024');
  assert.equal(lanes[0].env.AGENT_MANAGER_LANE_NUM_BATCH, undefined);
  assert.equal(getLanes(withRegistry([RX580]))[1].env.AGENT_MANAGER_LANE_NUM_BATCH, undefined);
  for (const bad of [1, 16, 9000, 1.5, '1024']) assert.equal(getLanes(withRegistry([{ ...RX580, numBatch: bad }])).length, 1, `numBatch ${bad} fails closed`);
});

test('review daemons: the host lane always has `reviewer`; the P40 opts in by env, a registry lane by `reviewer: true`; bad values fail closed', () => {
  const { reviewerLanes } = require('./lanes.js');
  const p40 = { AGENT_MANAGER_P40_OLLAMA_URL: 'http://p40:11434', AGENT_MANAGER_P40_MODEL: 'qwen3.8-p40:27b' };
  assert.deepEqual(reviewerLanes({ ...withRegistry([]), ...p40 }).map((r) => r.reviewerId), ['reviewer'], 'P40 does not review by default');
  assert.deepEqual(reviewerLanes({ ...withRegistry([]), ...p40, AGENT_MANAGER_P40_REVIEWER: 'true' }).map((r) => r.reviewerId), ['reviewer', 'reviewer-p40']);
  assert.deepEqual(reviewerLanes({ ...withRegistry([]), ...p40, AGENT_MANAGER_P40_REVIEWER: 'no' }).map((r) => r.reviewerId), ['reviewer']);
  assert.deepEqual(reviewerLanes(withRegistry([{ ...RX580, reviewer: true }])).map((r) => r.reviewerId), ['reviewer', 'reviewer-rx580']);
  assert.equal(getLanes(withRegistry([{ ...RX580, reviewer: 'yes' }])).length, 1, 'a non-boolean reviewer fails closed');
});

test('node src/lanes.js --reviewers lists "<reviewerId> <workerLaneId>" for the extra review daemons only', () => {
  const { execFileSync } = require('child_process');
  const out = execFileSync(process.execPath, [path.join(__dirname, 'lanes.js'), '--reviewers'], {
    env: { ...process.env, AGENT_MANAGER_LANES_PATH: '/nonexistent/lanes.json', AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_P40_OLLAMA_URL: 'http://p40:11434', AGENT_MANAGER_P40_MODEL: 'm', AGENT_MANAGER_P40_REVIEWER: 'true' }, encoding: 'utf8',
  });
  assert.equal(out.trim(), 'reviewer-p40 worker-p40');
});

// ---- provider: 'cloud' lanes (the cloud-providers gateway), explicit and bounded ----
const CLOUD = { gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7450', model: 'claude-haiku-5-5', taskClasses: ['adhoc'] };
const idsOf = (entries) => getLanes(withRegistry(entries)).map((l) => l.id);

test('cloud: an entry with a taskClasses allowlist becomes a bounded lane carrying provider and cloud', () => {
  const lane = getLanes(withRegistry([CLOUD]))[1];
  assert.equal(lane.id, 'worker-cloud');
  assert.equal(lane.cloud, true);
  assert.equal(lane.provider, 'cloud');
  assert.deepEqual(lane.taskClasses, ['adhoc']);
  assert.equal(lane.preempt, 'never');
  assert.equal(lane.reviewer, false);
  assert.equal(lane.numCtx, null);
  assert.deepEqual(lane.env, { OLLAMA_URL: 'http://127.0.0.1:7450', LOCAL_MODEL: 'claude-haiku-5-5', AGENT_MANAGER_GPU_YIELD_APPS: '', AGENT_MANAGER_LANE_NUM_CTX: '800000' });
});

test('cloud: taskClasses may be absent or null -- the lane carries null (any task source); an array stays an allowlist', () => {
  const { taskClasses, ...bare } = CLOUD;
  const lane = getLanes(withRegistry([bare]))[1];
  assert.equal(lane.id, 'worker-cloud');
  assert.equal(lane.taskClasses, null);
  assert.equal(getLanes(withRegistry([{ ...CLOUD, taskClasses: null }]))[1].taskClasses, null);
  assert.deepEqual(getLanes(withRegistry([CLOUD]))[1].taskClasses, ['adhoc'], 'an allowlist is unchanged');
  assert.deepEqual(idsOf([bare, RX580]), ['worker-3090', 'worker-cloud', 'worker-rx580']);
});

test('cloud: an empty or non-array taskClasses still drops the lane, siblings survive', () => {
  assert.deepEqual(idsOf([{ ...CLOUD, taskClasses: [] }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...CLOUD, taskClasses: 'adhoc' }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...CLOUD, taskClasses: [] }, RX580]), ['worker-3090', 'worker-rx580']);
});

test('script: a script lane without a taskClasses allowlist is still dropped', () => {
  const script = { gpu: 'tuner', provider: 'script', ollamaUrl: 'http://127.0.0.1:7449' };
  assert.deepEqual(idsOf([script]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...script, taskClasses: null }]), ['worker-3090']);
});

test('cloud: reviewer:true is still refused', () => {
  assert.deepEqual(idsOf([{ ...CLOUD, reviewer: true }]), ['worker-3090']);
});

test('reviews: a cloud lane defaults to true and accepts true or false', () => {
  assert.equal(getLanes(withRegistry([CLOUD]))[1].reviews, true);
  assert.equal(getLanes(withRegistry([{ ...CLOUD, reviews: true }]))[1].reviews, true);
  assert.equal(getLanes(withRegistry([{ ...CLOUD, reviews: false }]))[1].reviews, false);
});

test('reviews: a non-boolean value drops the cloud entry with a warning', () => {
  const realWrite = process.stderr.write;
  let captured = '';
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  try {
    assert.deepEqual(idsOf([{ ...CLOUD, gpu: 'badrev', reviews: 'yes' }]), ['worker-3090']);
  } finally {
    process.stderr.write = realWrite;
  }
  assert.match(captured, /reviews must be true or false/);
});

test('reviews: absent on script lanes', () => {
  const lane = getLanes(withRegistry([{ gpu: 'tuner', provider: 'script', ollamaUrl: 'http://127.0.0.1:7449', taskClasses: ['tuning_experiment'] }]))[1];
  assert.equal('reviews' in lane, false);
});

const LIVE_REGISTRY = path.join(__dirname, '..', 'lanes.json');
test('real lanes.json (read-only): exactly 24 enabled cloud lanes, each allowlisted to adhoc', { skip: !fs.existsSync(LIVE_REGISTRY) && 'no lanes.json in this checkout' }, () => {
  const raw = JSON.parse(fs.readFileSync(LIVE_REGISTRY, 'utf8'));
  const entries = Array.isArray(raw) ? raw : raw.lanes;
  const cloudEntries = entries.filter((e) => e && e.provider === 'cloud' && e.enabled !== false);
  const cloudLanes = getLanes({ AGENT_MANAGER_LANES_PATH: LIVE_REGISTRY, AGENT_MANAGER_LOCAL_GPU: '3090' }).filter((l) => l.cloud);
  assert.equal(cloudEntries.length, 24);
  assert.equal(cloudLanes.length, 24);
  for (const l of cloudLanes) assert.deepEqual(l.taskClasses, ['adhoc'], l.id);
});

test('cloud: preempt other than never, a reviewer daemon, or an unknown provider drops the entry', () => {
  assert.deepEqual(idsOf([{ ...CLOUD, preempt: 'always' }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...CLOUD, preempt: 'age-gated' }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...CLOUD, preempt: 'never' }]), ['worker-3090', 'worker-cloud']);
  assert.deepEqual(idsOf([{ ...CLOUD, reviewer: true }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...CLOUD, provider: 'openai' }]), ['worker-3090']);
});

test('cloud: numCtx and numBatch describe a GPU, so they are ignored (even invalid values) and never reach the env', () => {
  const lane = getLanes(withRegistry([{ ...CLOUD, numCtx: 100, numBatch: 5 }]))[1];
  assert.equal(lane.id, 'worker-cloud');
  assert.equal(lane.numCtx, null);
  assert.equal(lane.numBatch, null);
  assert.deepEqual(Object.keys(lane.env).sort(), ['AGENT_MANAGER_GPU_YIELD_APPS', 'AGENT_MANAGER_LANE_NUM_CTX', 'LOCAL_MODEL', 'OLLAMA_URL']);
  assert.equal(lane.env.AGENT_MANAGER_LANE_NUM_CTX, '800000', 'the cloud context budget, not the ignored numCtx');
});

test('cloud: laneAllowsSource ignores the allowlist -- cloud lanes claim any source', () => {
  const lane = getLanes(withRegistry([CLOUD, RX580]))[1];
  // Cloud lane: taskClasses is ignored, so it claims anything including sources not in the allowlist
  assert.equal(laneAllowsSource(lane, 'adhoc'), true, 'taskClasses entry is allowed');
  assert.equal(laneAllowsSource(lane, 'function_length_review'), true, 'non-allowlisted source is also allowed (cloud bypasses taskClasses)');
  assert.equal(laneAllowsSource(lane, 'observability_review'), true, 'another non-allowlisted source is also allowed');
  assert.equal(laneAllowsSource(lane, undefined), true, 'undefined source is also allowed');
  // Non-cloud lane (rx580, no allowlist) is unaffected
  assert.equal(laneAllowsSource(getLanes(withRegistry([CLOUD, RX580]))[2], 'function_length_review'), true, 'the rx580 lane (no allowlist) is unaffected');
});

test('ollama lanes are unchanged: an explicit provider ollama equals the default, and no lane gains cloud keys', () => {
  const plain = getLanes(withRegistry([RX580]));
  const explicit = getLanes(withRegistry([{ ...RX580, provider: 'ollama' }]));
  assert.deepEqual(explicit, plain);
  for (const lane of getLanes(withRegistry([RX580, CLOUD])).filter((l) => l.id !== 'worker-cloud')) {
    assert.equal('cloud' in lane, false, `${lane.id} must not gain a cloud key`);
    assert.equal('provider' in lane, false, `${lane.id} must not gain a provider key`);
  }
});

test('cloud: a cloud lane and an ollama lane coexist in registry order', () => {
  assert.deepEqual(idsOf([RX580, CLOUD]), ['worker-3090', 'worker-rx580', 'worker-cloud']);
});

test('lanes.example.json ships a disabled cloud entry that becomes a valid bounded lane once enabled', () => {
  const entries = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lanes.example.json'), 'utf8'));
  const example = entries.find((e) => e.provider === 'cloud');
  assert.ok(example, 'example has a cloud entry');
  assert.equal(example.enabled, false);
  assert.deepEqual(example.taskClasses, ['adhoc']);
  assert.equal(idsOf(entries).includes('worker-cloud'), false, 'disabled: no lane');
  const enabled = entries.map((e) => (e.provider === 'cloud' ? { ...e, enabled: true } : e));
  const lane = getLanes(withRegistry(enabled)).find((l) => l.id === 'worker-cloud');
  assert.equal(lane.cloud, true);
  assert.deepEqual(lane.taskClasses, ['adhoc']);
});

// ---- isCloudEndpoint: GPU-only logic asks "is this endpoint the cloud gateway?" ----
const { isCloudEndpoint } = require('./lanes.js');

test('isCloudEndpoint: true only for an enabled cloud lane endpoint (trailing slash ignored), false for GPU lanes, disabled entries and junk', () => {
  const env = withRegistry([RX580, CLOUD]);
  assert.equal(isCloudEndpoint('http://127.0.0.1:7450', env), true);
  assert.equal(isCloudEndpoint('http://127.0.0.1:7450/', env), true);
  assert.equal(isCloudEndpoint(' http://127.0.0.1:7450 ', env), true);
  assert.equal(isCloudEndpoint(RX580.ollamaUrl, env), false);
  assert.equal(isCloudEndpoint('http://localhost:11434', env), false);
  assert.equal(isCloudEndpoint('', env), false);
  assert.equal(isCloudEndpoint(undefined, env), false);
  assert.equal(isCloudEndpoint('http://127.0.0.1:7450', withRegistry([{ ...CLOUD, enabled: false }])), false, 'a disabled cloud entry is no lane');
  assert.equal(isCloudEndpoint('http://127.0.0.1:7450', withRegistry('{ not json')), false, 'a garbage registry never throws');
  assert.equal(isCloudEndpoint('http://127.0.0.1:7450', noRegistry), false);
});

// ---- provider: 'script' lanes (a script handler, no model; 2026-11-02) ----
const SCRIPT = { gpu: 'tuner', provider: 'script', ollamaUrl: 'http://127.0.0.1:7449', taskClasses: ['tuning_experiment'] };

test('script: an entry with a taskClasses allowlist becomes a bounded lane carrying provider and script, and the model defaults to "script"', () => {
  const lane = getLanes(withRegistry([SCRIPT]))[1];
  assert.equal(lane.id, 'worker-tuner');
  assert.equal(lane.script, true);
  assert.equal(lane.provider, 'script');
  assert.equal('cloud' in lane, false, 'a script lane is not a cloud lane');
  assert.deepEqual(lane.taskClasses, ['tuning_experiment']);
  assert.equal(lane.preempt, 'never');
  assert.equal(lane.reviewer, false);
  assert.equal(lane.model, 'script');
  assert.deepEqual(lane.env, { OLLAMA_URL: 'http://127.0.0.1:7449', LOCAL_MODEL: 'script', AGENT_MANAGER_GPU_YIELD_APPS: '', AGENT_MANAGER_LANE_PROVIDER: 'script' });
});

test('script: an explicit model is kept, an empty or non-string model drops the entry', () => {
  assert.equal(getLanes(withRegistry([{ ...SCRIPT, model: 'my-script' }]))[1].model, 'my-script');
  assert.deepEqual(idsOf([{ ...SCRIPT, model: '' }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, model: 7 }]), ['worker-3090']);
});

test('script: fail closed -- no allowlist (absent, null, empty or not an array) drops the lane, siblings survive', () => {
  const { taskClasses, ...bare } = SCRIPT;
  assert.deepEqual(idsOf([bare]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, taskClasses: null }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, taskClasses: [] }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, taskClasses: 'tuning_experiment' }]), ['worker-3090']);
  assert.deepEqual(idsOf([bare, RX580]), ['worker-3090', 'worker-rx580']);
});

test('script: preempt other than never, a reviewer daemon, or a missing ollamaUrl drops the entry', () => {
  assert.deepEqual(idsOf([{ ...SCRIPT, preempt: 'always' }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, preempt: 'age-gated' }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, preempt: 'never' }]), ['worker-3090', 'worker-tuner']);
  assert.deepEqual(idsOf([{ ...SCRIPT, reviewer: true }]), ['worker-3090']);
  assert.deepEqual(idsOf([{ ...SCRIPT, ollamaUrl: 'not a url' }]), ['worker-3090']);
});

test('script: numCtx and numBatch describe a GPU, so they are ignored (even invalid values) and never reach the env', () => {
  const lane = getLanes(withRegistry([{ ...SCRIPT, numCtx: 100, numBatch: 5 }]))[1];
  assert.equal(lane.id, 'worker-tuner');
  assert.equal(lane.numCtx, null);
  assert.equal(lane.numBatch, null);
  assert.deepEqual(Object.keys(lane.env).sort(), ['AGENT_MANAGER_GPU_YIELD_APPS', 'AGENT_MANAGER_LANE_PROVIDER', 'LOCAL_MODEL', 'OLLAMA_URL']);
});

test('script: laneAllowsSource honours the allowlist (the tuning source yes, an adhoc task and unknown sources no)', () => {
  const lane = getLanes(withRegistry([SCRIPT, RX580]))[1];
  assert.equal(lane.id, 'worker-tuner');
  assert.equal(laneAllowsSource(lane, 'tuning_experiment'), true);
  assert.equal(laneAllowsSource(lane, 'adhoc'), false);
  assert.equal(laneAllowsSource(lane, 'something_else'), false);
  assert.equal(laneAllowsSource(lane, undefined), false);
  assert.equal(laneAllowsSource(getLanes(withRegistry([SCRIPT, RX580]))[2], 'adhoc'), true, 'the rx580 lane (no allowlist) is unaffected');
});

test('script: ollama and cloud lanes gain no script key, and a script lane coexists with them in registry order', () => {
  for (const lane of getLanes(withRegistry([RX580, CLOUD, SCRIPT])).filter((l) => l.id !== 'worker-tuner')) {
    assert.equal('script' in lane, false, `${lane.id} must not gain a script key`);
  }
  assert.deepEqual(idsOf([RX580, CLOUD, SCRIPT]), ['worker-3090', 'worker-rx580', 'worker-cloud', 'worker-tuner']);
});

test('script: an unknown provider is still refused (the allowed list is ollama, cloud and script)', () => {
  assert.deepEqual(idsOf([{ ...SCRIPT, provider: 'scripts' }]), ['worker-3090']);
});

test('lanes.example.json ships a disabled script entry that becomes a valid bounded lane once enabled', () => {
  const entries = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lanes.example.json'), 'utf8'));
  const example = entries.find((e) => e.provider === 'script');
  assert.ok(example, 'example has a script entry');
  assert.equal(example.enabled, false);
  assert.deepEqual(example.taskClasses, ['tuning_experiment']);
  assert.equal(idsOf(entries).includes('worker-tuner'), false, 'disabled: no lane');
  const enabled = entries.map((e) => (e.provider === 'script' ? { ...e, enabled: true } : e));
  const lane = getLanes(withRegistry(enabled)).find((l) => l.id === 'worker-tuner');
  assert.equal(lane.script, true);
  assert.deepEqual(lane.taskClasses, ['tuning_experiment']);
});

const { isScriptEndpoint } = require('./lanes.js');

test('isScriptEndpoint: true only for an enabled script lane endpoint (trailing slash ignored), false for GPU and cloud lanes, disabled entries and junk', () => {
  const env = withRegistry([RX580, CLOUD, SCRIPT]);
  assert.equal(isScriptEndpoint('http://127.0.0.1:7449', env), true);
  assert.equal(isScriptEndpoint('http://127.0.0.1:7449/', env), true);
  assert.equal(isScriptEndpoint(' http://127.0.0.1:7449 ', env), true);
  assert.equal(isScriptEndpoint(RX580.ollamaUrl, env), false);
  assert.equal(isScriptEndpoint(CLOUD.ollamaUrl, env), false, 'the cloud gateway is not a script endpoint');
  assert.equal(isScriptEndpoint('', env), false);
  assert.equal(isScriptEndpoint(undefined, env), false);
  assert.equal(isScriptEndpoint('http://127.0.0.1:7449', withRegistry([{ ...SCRIPT, enabled: false }])), false);
  assert.equal(isScriptEndpoint('http://127.0.0.1:7449', withRegistry('{ not json')), false);
  assert.equal(isCloudEndpoint('http://127.0.0.1:7449', env), false, 'and a script endpoint is not a cloud endpoint');
});

test('CLI --env: a cloud lane prints LANE_CLOUD_REVIEWS (true by default, false when reviews is false); other lanes print nothing extra', () => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, ...withRegistry([
    CLOUD,
    { ...CLOUD, gpu: 'cloud2', ollamaUrl: 'http://127.0.0.1:7480', reviews: false },
    RX580,
  ]) };
  const envLines = (id) => execFileSync('node', [path.join(__dirname, 'lanes.js'), '--env', id], { env, encoding: 'utf8' }).trim().split('\n');
  assert.ok(envLines('worker-cloud').includes('LANE_CLOUD_REVIEWS=true'), 'default is true');
  assert.ok(envLines('worker-cloud2').includes('LANE_CLOUD_REVIEWS=false'));
  assert.equal(envLines('worker-cloud').filter((l) => l.startsWith('LANE_CLOUD_REVIEWS=')).length, 1);
  assert.equal(envLines('worker-rx580').some((l) => l.startsWith('LANE_CLOUD_REVIEWS=')), false, 'a non-cloud lane keeps its exact output');
});

// ---- lane scope (projects / raisedFromPrefix) ----
const SCOPED = { gpu: 'scoped', ollamaUrl: 'http://scoped:11434', model: 'qwen3:8b', projects: ['core'], raisedFromPrefix: ['core/'] };

test('scope: absent projects and raisedFromPrefix -> lane is unscoped (null on both keys)', () => {
  const lane = getLanes(withRegistry([RX580]))[1];
  assert.equal(lane.projects, null);
  assert.equal(lane.raisedFromPrefix, null);
});

test('scope: valid projects and raisedFromPrefix are trimmed, de-duplicated, and carried on the lane', () => {
  const lane = getLanes(withRegistry([{ ...SCOPED, projects: [' core ', 'core', 'infra'], raisedFromPrefix: [' core/', 'core/'] }]))[1];
  assert.deepEqual(lane.projects, ['core', 'infra']);
  assert.deepEqual(lane.raisedFromPrefix, ['core/']);
});

test('scope: empty array drops the lane (projects)', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, projects: [] }])).map((l) => l.id), ['worker-3090']);
});

test('scope: empty array drops the lane (raisedFromPrefix)', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, raisedFromPrefix: [] }])).map((l) => l.id), ['worker-3090']);
});

test('scope: non-array drops the lane (projects)', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, projects: 'core' }])).map((l) => l.id), ['worker-3090']);
});

test('scope: non-array drops the lane (raisedFromPrefix)', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, raisedFromPrefix: 'core/' }])).map((l) => l.id), ['worker-3090']);
});

test('scope: non-string entry drops the lane (projects)', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, projects: ['core', 42] }])).map((l) => l.id), ['worker-3090']);
});

test('scope: non-string entry drops the lane (raisedFromPrefix)', () => {
  assert.deepEqual(getLanes(withRegistry([{ ...RX580, raisedFromPrefix: ['core/', null] }])).map((l) => l.id), ['worker-3090']);
});

test('scope: both keys together, valid', () => {
  const lane = getLanes(withRegistry([SCOPED]))[1];
  assert.deepEqual(lane.projects, ['core']);
  assert.deepEqual(lane.raisedFromPrefix, ['core/']);
});

test('scope: laneAllowsTask fails on project mismatch', () => {
  const lane = getLanes(withRegistry([SCOPED]))[1];
  assert.equal(laneAllowsTask(lane, { source: 'brain_dump_sort', raisedFrom: 'infra/fix' }, 'infra'), false);
});

test('scope: laneAllowsTask fails when raisedFrom is missing', () => {
  const lane = getLanes(withRegistry([SCOPED]))[1];
  assert.equal(laneAllowsTask(lane, { source: 'brain_dump_sort' }, 'core'), false);
  assert.equal(laneAllowsTask(lane, { source: 'brain_dump_sort', raisedFrom: 'core/fix' }), false);
});

test('scope: laneAllowsTask succeeds when both match', () => {
  const lane = getLanes(withRegistry([SCOPED]))[1];
  assert.equal(laneAllowsTask(lane, { source: 'brain_dump_sort', raisedFrom: 'core/fix' }, 'core'), true);
  assert.equal(laneAllowsTask(lane, { source: 'brain_dump_sort', raisedFrom: 'core/another' }, 'core'), true);
});

test('scope: laneAllowsTask ignores scope for a reviewer lane', () => {
  const lane = getLanes(withRegistry([SCOPED]))[1];
  const reviewer = { ...lane, reviewer: true };
  assert.equal(laneAllowsTask(reviewer, { source: 'brain_dump_sort', raisedFrom: 'wrong/x' }, 'wrong'), true);
  assert.equal(laneAllowsTask(reviewer, { source: 'brain_dump_sort', raisedFrom: 'wrong/x' }), true, 'missing project is OK for reviewer');
});

test('scope: laneAllowsTask fails closed when project is null', () => {
  const lane = getLanes(withRegistry([SCOPED]))[1];
  assert.equal(laneAllowsTask(lane, { source: 'brain_dump_sort', raisedFrom: 'core/x' }, null), false);
});

test('scope: CLI --env prints LANE_PROJECTS and LANE_RAISED_FROM_PREFIX (empty for unscoped, comma-joined for scoped)', () => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, ...withRegistry([RX580, SCOPED]) };
  const unscoped = execFileSync('node', [path.join(__dirname, 'lanes.js'), '--env', 'worker-rx580'], { env, encoding: 'utf8' }).trim().split('\n');
  const scoped = execFileSync('node', [path.join(__dirname, 'lanes.js'), '--env', 'worker-scoped'], { env, encoding: 'utf8' }).trim().split('\n');
  assert.ok(unscoped.includes('LANE_PROJECTS='), 'unscoped lane prints LANE_PROJECTS=');
  assert.ok(unscoped.includes('LANE_RAISED_FROM_PREFIX='), 'unscoped lane prints LANE_RAISED_FROM_PREFIX=');
  assert.ok(scoped.includes('LANE_PROJECTS=core'), 'scoped lane prints its projects');
  assert.ok(scoped.includes('LANE_RAISED_FROM_PREFIX=core/'), 'scoped lane prints its raisedFromPrefix');
});

// ---- contextTokens: a cloud lane's own context budget (2026-12-02) ----
test('contextTokens: a Claude 5.x cloud lane defaults to 80% of its 1M window (800000) in its env and on the lane object', () => {
  const lane = getLanes(withRegistry([CLOUD]))[1];
  assert.equal(lane.contextTokens, 800000);
  assert.equal(lane.env.AGENT_MANAGER_LANE_NUM_CTX, '800000');
});

test('contextTokens: the default follows the model: every Claude 5.x model 800000, an older or unknown Claude model 160000, a lane value wins', () => {
  const dflt = (model, extra = {}) => getLanes(withRegistry([{ ...CLOUD, model, ...extra }]))[1].contextTokens;
  for (const m of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5-6', 'claude-fable-5-2']) assert.equal(dflt(m), 800000, m);
  for (const m of ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-test']) assert.equal(dflt(m), 160000, m);
  assert.equal(dflt('claude-haiku-5-5', { contextTokens: 120000 }), 120000);
  assert.equal(cloudDefaultContextTokens('claude-haiku-5-5'), 800000);
  assert.equal(cloudDefaultContextTokens(undefined), 160000);
});

test('contextTokens: a whole number 8192..1000000 is used as given', () => {
  assert.equal(getLanes(withRegistry([{ ...CLOUD, contextTokens: 8192 }]))[1].env.AGENT_MANAGER_LANE_NUM_CTX, '8192');
  assert.equal(getLanes(withRegistry([{ ...CLOUD, contextTokens: 120000 }]))[1].contextTokens, 120000);
  assert.equal(getLanes(withRegistry([{ ...CLOUD, contextTokens: 1000000 }]))[1].env.AGENT_MANAGER_LANE_NUM_CTX, '1000000');
  assert.equal(getLanes(withRegistry([{ ...CLOUD, contextTokens: null }]))[1].contextTokens, 800000, 'null = the default');
});

test('contextTokens: out of range or not a whole number drops the cloud entry, siblings survive', () => {
  const realWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.deepEqual(idsOf([{ ...CLOUD, contextTokens: 8191 }, RX580]), ['worker-3090', 'worker-rx580']);
    assert.deepEqual(idsOf([{ ...CLOUD, gpu: 'cbig', contextTokens: 1000001 }]), ['worker-3090']);
    assert.deepEqual(idsOf([{ ...CLOUD, gpu: 'cfrac', contextTokens: 120000.5 }]), ['worker-3090']);
    assert.deepEqual(idsOf([{ ...CLOUD, gpu: 'cstr', contextTokens: '120000' }]), ['worker-3090']);
  } finally {
    process.stderr.write = realWrite;
  }
});

test('contextTokens: ollama and script lanes keep their exact shape (no contextTokens key, no context env unless numCtx)', () => {
  const plain = getLanes(withRegistry([RX580]))[1];
  assert.equal('contextTokens' in plain, false);
  assert.equal(plain.env.AGENT_MANAGER_LANE_NUM_CTX, undefined);
  const withKey = getLanes(withRegistry([{ ...RX580, contextTokens: 120000 }]))[1];
  assert.equal(withKey.id, 'worker-rx580');
  assert.equal('contextTokens' in withKey, false);
  assert.equal(withKey.env.AGENT_MANAGER_LANE_NUM_CTX, undefined, 'contextTokens is ignored on an ollama lane');
  const script = getLanes(withRegistry([{ gpu: 'tuner', provider: 'script', ollamaUrl: 'http://127.0.0.1:7449', taskClasses: ['x'] }]))[1];
  assert.equal('contextTokens' in script, false);
  assert.equal(script.env.AGENT_MANAGER_LANE_NUM_CTX, undefined);
});

test('contextTokens: gpu-capacity reads the cloud lane env as the pinned context the forced-summary check compares with', () => {
  const { execFileSync } = require('node:child_process');
  const env = getLanes(withRegistry([CLOUD]))[1].env;
  const out = execFileSync(process.execPath, ['-e', "process.stdout.write(String(require('./src/gpu-capacity.js').PINNED_NUM_CTX))"],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, ...env } }).toString();
  assert.equal(out, '800000');
});
