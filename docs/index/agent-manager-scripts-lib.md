# agent-manager: scripts/lib/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## bg

- `scripts/lib/bg-priority.sh` -- Provides a sourced shell helper that prints 'nice -n 19' and 'ionice -c3' as background-priority prefix words, degrading safely when those tools are missing.
- `scripts/lib/bg-priority.test.sh` -- Tests that bg_priority_prefix emits the nice/ionice prefix correctly and that start_singleton_bg still launches with that prefix applied.

## other

- `scripts/lib/dead-process-loop.sh` -- Starts a background loop that detects dead pipeline processes and restarts or kills them every tick, independent of the other sweeps.
- `scripts/lib/heartbeat-loop.sh` -- Runs a background loop that writes the watchdog's heartbeat every minute, so the dashboard shows it alive even when its main loop is busy.
- `scripts/lib/plugin-watchdog-loop.sh` -- Runs the plugins' watchdog scripts on their own fixed 60-second tick in the background, so a slow queue-watcher pass can't stall the worker triggers.
- `scripts/lib/start-singleton-bg.sh` -- Starts a long shell command detached in the background, guarded by an exclusive flock so only one copy runs at a time.
- `scripts/lib/sweep-durations.sh` -- Times each script the watchdog runs by wrapping 'node' calls, recording the duration and exit code to per-script files so slow sweeps can be found.
<!-- wiki-index:end -->
