'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { planRecovery } = require('../src/crash-recovery-plan.js');
const { run } = require('./crash-recover.js');

const base = { dashboardActive: true, dashboardAnswers: true, registryListening: true, lanAddressUp: true, tailscaleHas100Address: true };
const ensure = (p) => p.actions.filter((a) => a.action === 'ensure node grimm');

test('one missing role among healthy roles plans ensure node grimm', () => {
  const p = planRecovery({ ...base, nodeHeartbeat: { roles: ['intake', 'pull'] } });
  assert.strictEqual(ensure(p).length, 1);
  assert.deepStrictEqual(ensure(p)[0].missing, ['worker']);
});

test('missing role is planned even while the dashboard is down', () => {
  const p = planRecovery({ dashboardActive: false, nodeHeartbeat: { roles: ['intake', 'pull'] } });
  assert.strictEqual(ensure(p).length, 1);
});

test('all roles present: not planned, skipped records no-missing-role', () => {
  const p = planRecovery({ ...base, nodeHeartbeat: { roles: ['intake', 'pull', 'worker'] } });
  assert.strictEqual(ensure(p).length, 0);
  assert.ok(p.skipped.some((s) => s.reason === 'no-missing-role'));
});

test('absent or role-less heartbeat: not planned, skipped records heartbeat-unknown', () => {
  for (const hb of [null, {}]) {
    const p = planRecovery({ ...base, nodeHeartbeat: hb });
    assert.strictEqual(ensure(p).length, 0);
    assert.ok(p.skipped.some((s) => s.reason === 'heartbeat-unknown'));
  }
});

test('runner calls ssh only when the action is planned', async () => {
  let calls = 0;
  const ensureSsh = async () => { calls += 1; return true; };
  await run({ ...base, nodeHeartbeat: { roles: ['intake', 'pull', 'worker'] } }, { ensureSsh });
  assert.strictEqual(calls, 0);
  const out = await run({ ...base, nodeHeartbeat: { roles: ['intake'] } }, { ensureSsh });
  assert.strictEqual(calls, 1);
  assert.strictEqual(out.results[0].ok, true);
});
