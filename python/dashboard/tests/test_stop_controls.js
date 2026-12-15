// Node test for the Project tab's stop controls (friction 678): one click on Stop can never force-stop.
// The function under test is cut out of project-tab.js itself, not re-implemented here.
'use strict';
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'project-tab.js'), 'utf8');
const start = src.indexOf('const FORCE_STOP_DELAY_MS');
const end = src.indexOf('let stopRequestedAt = 0;');
assert.ok(start > 0 && end > start, 'stopControls block found in project-tab.js');
const { stopControls, FORCE_STOP_DELAY_MS } = new Function(`${src.slice(start, end)}\nreturn { stopControls, FORCE_STOP_DELAY_MS };`)();

const T0 = 1_000_000;
// Before a stop: the normal Stop button, no force control.
let c = stopControls({ stopRequested: false, stopRequestedAt: 0, now: T0, drainCount: 0, forceArmed: false });
assert.deepStrictEqual([c.label, c.disabled, c.showForce], ['Stop Pipeline', false, false]);

// Right after the click (and a second click a moment later): the main button is disabled 'Stopping...', no force control exists yet.
for (const dt of [0, 500, FORCE_STOP_DELAY_MS - 1]) {
  c = stopControls({ stopRequested: true, stopRequestedAt: T0, now: T0 + dt, drainCount: 0, forceArmed: false });
  assert.strictEqual(c.label, 'Stopping...', `dt ${dt}`);
  assert.strictEqual(c.disabled, true, `main button disabled at dt ${dt}`);
  assert.strictEqual(c.showForce, false, `no force control at dt ${dt}`);
}

// After the delay: the separate force control appears; the main button stays disabled and says Stopping.
c = stopControls({ stopRequested: true, stopRequestedAt: T0, now: T0 + FORCE_STOP_DELAY_MS, drainCount: 2, forceArmed: false });
assert.strictEqual(c.showForce, true);
assert.strictEqual(c.disabled, true);
assert.strictEqual(c.label, 'Stopping... (2 drains still running)');
assert.strictEqual(c.forceLabel, 'Force Stop...');
assert.strictEqual(stopControls({ stopRequested: true, stopRequestedAt: T0, now: T0 + 20000, drainCount: 1, forceArmed: false }).label, 'Stopping... (1 drain still running)');

// Armed: the force control asks for a second click.
c = stopControls({ stopRequested: true, stopRequestedAt: T0, now: T0 + FORCE_STOP_DELAY_MS, drainCount: 0, forceArmed: true });
assert.match(c.forceLabel, /Click again to force stop/);

// The page wires the button so the main control never calls forceStopPipeline directly.
assert.ok(!/startBtn\.onclick = stopRequested \? forceStopPipeline/.test(src), 'the main button is never switched to force stop');
assert.ok(/forceBtn\.onclick = onForceStopClick/.test(src), 'the force control goes through the arming click');
console.log('ok test_stop_controls');
