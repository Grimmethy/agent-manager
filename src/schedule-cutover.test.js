'use strict';

// systemd is a fake that answers from a table: nothing real is asked, enabled or disabled.
const test = require('node:test');
const assert = require('node:assert/strict');
const { timerStillOn, OFF_STATES } = require('./schedule-cutover');

const systemd = (enabled, active = 'inactive', extra = {}) => {
  const calls = [];
  const systemctl = (args) => {
    calls.push(args.join(' '));
    return args[0] === 'is-enabled' ? { stdout: enabled ? `${enabled}\n` : '', stderr: '', ...extra } : { stdout: `${active}\n`, stderr: '' };
  };
  return { calls, systemctl };
};

test('an enabled timer is refused, and the answer names it and what to do', () => {
  const s = systemd('enabled');
  assert.match(timerStillOn('books-sync', s), /^refused: the systemd timer books-sync\.timer is enabled\. .*disable --now books-sync\.timer/);
  assert.deepEqual(s.calls, ['is-enabled books-sync.timer']);
});

test('every state that can still start the job is refused', () => {
  for (const state of ['enabled-runtime', 'linked', 'static', 'indirect', 'generated', 'transient', 'alias', 'bad', '']) {
    assert.match(timerStillOn('x.timer', systemd(state)), /refused/, state || '(empty)');
  }
});

test('a disabled, masked or unknown timer that is not running is allowed', () => {
  assert.deepEqual(OFF_STATES, ['disabled', 'masked', 'masked-runtime', 'not-found']);
  for (const state of ['disabled', 'masked', 'masked-runtime', 'not-found']) assert.equal(timerStillOn('x.timer', systemd(state)), null, state);
  assert.equal(timerStillOn('x', systemd('', 'inactive', { stderr: 'Failed to get unit file state for x.timer: No such file or directory' })), null);
});

test('a disabled timer that is still running is refused', () => {
  for (const state of ['active', 'activating']) assert.match(timerStillOn('x', systemd('disabled', state)), /still running/, state);
});

test('when systemd cannot be asked the entry is refused', () => {
  const broken = { systemctl: () => ({ error: new Error('spawn systemctl ENOENT') }) };
  assert.match(timerStillOn('x', broken), /could not be asked about x\.timer \(spawn systemctl ENOENT\)/);
  const half = { systemctl: (args) => (args[0] === 'is-enabled' ? { stdout: 'disabled\n' } : { error: new Error('timeout') }) };
  assert.match(timerStillOn('x', half), /could not be asked/);
});
