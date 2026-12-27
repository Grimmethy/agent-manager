'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.join(__dirname, 'role-call-check.js');
const CLIENT = path.join(__dirname, '..', 'src', 'claude-client.js');
const CLEAN = ['CLAUDE_CLI_BIN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'AGENT_MANAGER_PIPELINE_DIR', 'STALLED_CRITICAL_MODEL', 'QUESTION_ROLE_SKILLS_DIR'];
const GOOD = { kind: 'other', action: 'up', reason: 'the stall is a bad path', recommendation: 'Fix the path.', evidence: 'src/q.js:12' };
const STATUS = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' });

function writeQueue(pipeline) {
  const dir = path.join(pipeline, 'queue', 'questions');
  fs.mkdirSync(dir, { recursive: true });
  const record = { id: 'Q1', source: 'role_question', title: 'Q title', filedAt: '2026-12-01T00:00:00.000Z', promptContext: { rawText: 'Is the path right?' }, question: { holder: 'dev-manager', state: 'waiting', passes: [{ from: 'worker', to: 'dev-manager', reason: 'stalled' }] }, stalledTask: { id: 'HUB0042', project: '/x', critical: true } };
  fs.writeFileSync(path.join(dir, 'Q1.json'), JSON.stringify(record));
}

function standIn(dir, reply) {
  const bin = path.join(dir, 'claude');
  const counter = path.join(dir, 'calls');
  const envelope = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(reply) });
  fs.writeFileSync(bin, `#!/bin/sh\nif [ $1 = auth ]; then echo '${STATUS}'; exit 0; fi\necho x >> '${counter}'\ncat > /dev/null\necho '${envelope}'\n`, { mode: 0o755 });
  return { bin, counter };
}

function calls(counter) {
  return fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0;
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

async function run(role, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcc-'));
  const pipeline = path.join(root, 'pipeline');
  const bins = path.join(root, 'bin');
  fs.mkdirSync(pipeline);
  fs.mkdirSync(bins);
  const skills = path.join(root, 'skills');
  for (const role of ['principles', 'dev-manager']) { fs.mkdirSync(path.join(skills, role), { recursive: true }); fs.writeFileSync(path.join(skills, role, 'SKILL.md'), '# ' + role + '\n'); }
  if (opts.queue !== false) writeQueue(pipeline);
  const { bin, counter } = standIn(bins, opts.reply || GOOD);
  const saved = Object.fromEntries(CLEAN.map((k) => [k, process.env[k]]));
  try {
    for (const k of CLEAN) delete process.env[k];
    process.env.CLAUDE_CLI_BIN = bin;
    process.env.AGENT_MANAGER_PIPELINE_DIR = pipeline;
    process.env.QUESTION_ROLE_SKILLS_DIR = skills;
    Object.assign(process.env, opts.env || {});
    delete require.cache[CLIENT];
    const { runCheck } = require(SCRIPT);
    const before = snapshot(pipeline);
    const lines = [];
    const r = await runCheck({ role, env: process.env, out: (l) => lines.push(l), consumer: opts.consumer });
    assert.deepStrictEqual(snapshot(pipeline), before, 'the queue must be unchanged');
    return { code: r.code, line: lines.join('\n'), calls: calls(counter) };
  } finally {
    for (const k of CLEAN) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    delete require.cache[CLIENT];
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a good reply passes with exactly one call', async () => {
  const r = await run('dev-manager');
  assert.strictEqual(r.code, 0);
  assert.match(r.line, /passed/);
  assert.strictEqual(r.calls, 1);
});

test('a refused usage label fails and names the consumer', async () => {
  const r = await run('dev-manager', { consumer: 'bad label' });
  assert.strictEqual(r.code, 1);
  assert.match(r.line, /consumer/);
  assert.strictEqual(r.calls, 0);
});

test('a failed sign-in fails with sign-in in the reason', async () => {
  const r = await run('dev-manager', { env: { ANTHROPIC_PROFILE: 'x' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.line, /sign-in/);
  assert.strictEqual(r.calls, 0);
});

test('no recorded question exits 3', async () => {
  const r = await run('dev-manager', { queue: false });
  assert.strictEqual(r.code, 3);
  assert.match(r.line, /no recorded question/);
  assert.strictEqual(r.calls, 0);
});

test('an unusable reply exits 1', async () => {
  const r = await run('dev-manager', { reply: { foo: 'bar' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.line, /unusable reply/);
  assert.strictEqual(r.calls, 1);
});

test('an unknown role exits 4', async () => {
  const r = await run('nonexistent-role');
  assert.strictEqual(r.code, 4);
  assert.strictEqual(r.calls, 0);
});
