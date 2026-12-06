# Drain relaunch gap after the 2026-11-18/19 reboot

Feature: automatic-crash-recovery-after-a-reboot-or-crash-the-system-brings-itself-back-and-says-what-it-did, item FF-1/1a (investigation only, no code change).

## What was seen
After wok rebooted on 2026-11-18/19 and the pipeline was running again, the pipeline-ops checker and merger drains did not relaunch for about 5 minutes. Their trigger state said `pipeline-stopped` / lingering. Running `bin/checker-trigger.js` and `bin/merger-trigger.js` by hand started them at once.

## What the code does with leftover state after a crash
- agent-manager-pipeline-ops `src/trigger.js`, `decide()`: a state file with `lingering: true` whose drain is not running returns `{ run: true, reason: 'the lingering drain is not running' }`. A stopped drain saves `lingering: true` (`save({ stopped, lingering: true })`), so a leftover state after a crash or a stop does NOT keep the drain down: the next trigger run starts it.
- The `pipeline-stopped` marker (`agentStateDir(env)/pipeline-stopped`) is created by stop.sh and removed by a start; a drain that sees it exits through `endStopped()`. Since 2026-11-29 (agent-manager-pipeline-ops 5b8cbb4) a drain that was stopped carries on when the pipeline was started again while it finished its tick.
- So the triggers themselves would relaunch the drains on their first run after the start. The question is when that first run happens.

## When the triggers run
- agent-manager `scripts/queue-watcher.sh` runs the plugin triggers (checker, merger and the other drains) through `scripts/run-plugin-watchdog-scripts.sh`, once per watchdog tick, AFTER the other steps of the tick.
- Before 2026-12-01 several of those earlier steps ran inline in the tick. The comments in queue-watcher.sh record the measured times: adhoc-staleness-flag 253 s, needs-clarification-triage 70 s (once a 15 minute hang), fix-signature-sweep 18.5 s, the brain-dump reconcile sweep, and "all 14 triggers wait" behind them.
- So after a start, the first tick that reached the triggers came several minutes late: the drains relaunched only when the tick got to its last step.

## Verdict
ROOT CAUSE CONFIRMED (for 2026-11-18/19): the drains were not kept down by stale state; the triggers that relaunch them ran at the end of a watchdog tick held for minutes by inline sweeps. The evidence is the run order in scripts/queue-watcher.sh and its own measured-time comments.

## The fix, and where it is
Already done on master: the slow tick scripts are started detached under a lock (`start_singleton_bg`), agent-manager 9b20a248e (2026-12-01, the reconcile sweep) and c36040303 (2026-12-01, "the watchdog starts the slow tick scripts detached"). The triggers no longer wait behind them.

## Not checked
- The tick length after the fix was not measured here.
- One later gap was seen on 2026-12-06: the checker drain exited at 14:52:11 local after a TERM and the trigger started a new one at 14:56:28 (about 4 minutes). That drain was stopped on purpose and restarted on the next trigger run; whether the tick still takes about 4 minutes to reach the triggers is NOT CONFIRMED and would be its own investigation.
