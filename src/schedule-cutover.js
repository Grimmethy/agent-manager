'use strict';

// The cutover guard (FF-5 of single-schedule-source): an entry marked `migratedFrom` takes over a job from a systemd user timer. While that
// timer is still enabled (or running), the scheduler refuses the entry, so the job can never run twice. It only asks systemd; it never
// enables, disables or stops anything. When systemd cannot say, the answer is "refused".

const { spawnSync } = require('child_process');

// `is-enabled` answers that mean the timer will not start the job by itself.
const OFF_STATES = ['disabled', 'masked', 'masked-runtime', 'not-found'];
const ASK_TIMEOUT_MS = 10000;

function ask(args) {
  return spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: ASK_TIMEOUT_MS });
}

// null when the entry may run, else why it is refused. `migratedFrom` names the timer, with or without ".timer".
function timerStillOn(migratedFrom, { systemctl = ask } = {}) {
  const unit = migratedFrom.endsWith('.timer') ? migratedFrom : `${migratedFrom}.timer`;
  const refused = (why) => `refused: ${why}. Disable the old timer (systemctl --user disable --now ${unit}) before this entry can run.`;
  const enabled = systemctl(['is-enabled', unit]);
  if (enabled.error) return refused(`systemd could not be asked about ${unit} (${enabled.error.message})`);
  const state = String(enabled.stdout || '').trim().split('\n')[0];
  const unknownUnit = state === '' && /No such file or directory/.test(String(enabled.stderr || ''));
  if (!unknownUnit && !OFF_STATES.includes(state)) return refused(`the systemd timer ${unit} is ${state || 'in an unknown state'}`);
  const active = systemctl(['is-active', unit]);
  if (active.error) return refused(`systemd could not be asked about ${unit} (${active.error.message})`);
  if (['active', 'activating'].includes(String(active.stdout || '').trim())) return refused(`the systemd timer ${unit} is still running`);
  return null;
}

module.exports = { timerStillOn, OFF_STATES };
