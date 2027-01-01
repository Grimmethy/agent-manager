# Pipeline health audit

Summary: the deterministic live-system check reported 43 anomalies. The evidence list shows 29 of them (4 dead-worker entries, 24 log tail-read notices, 1 timeout match). The other 14 are cut off by the truncated list and were not classified in this pass.

## Dead workers (4)

| Worker ID | Status | Restart-path finding |
|---|---|---|
| worker-once1798075475363 | absent, restart not observed | See restart-path finding below. |
| worker-once1798075499081 | absent, restart not observed | See restart-path finding below. |
| worker-once1798076149726 | absent, restart not observed | See restart-path finding below. |
| worker-once1798076488549 | absent, restart not observed | See restart-path finding below. |

Restart-path finding (src/dead-process-check.js, read in this pass):
- `restartTargetFor` returns a restart target for a `worker-` id only when `laneById` finds a lane that is not `oneShot`. Otherwise it returns null.
- A stale heartbeat with no restart target produces a `flag` action (log only), not a `restart`.
- `startMissingActions` starts only lanes defined in the lanes registry that have no heartbeat file. A `worker-once` id that is not a defined lane is not covered by it.
- Not verified in this pass: whether these ids are one-shot lanes (src/lanes.js was not read), and whether any `flag` action was emitted for them on the last tick. No process list was read, so the absence is taken from the check's own evidence.
- Creation time, derived from the epoch-ms suffix (not checked against the workers' logs): about 2026-12-24 01:24 UTC, several days before 2026-12-27.

## Log tail-read notices (24 visible)

Each entry is a notice from the existing check that only the last 1048576 bytes of the file were scanned. It is not a fault.

Local workers (17): local-worker-worker-1.log, local-worker-worker-3090.log, local-worker-worker-cloud.log, local-worker-worker-cloud10.log, local-worker-worker-cloud2.log, local-worker-worker-cloud3.log, local-worker-worker-cloud4.log, local-worker-worker-cloud5.log, local-worker-worker-cloud6.log, local-worker-worker-cloud7.log, local-worker-worker-cloud8.log, local-worker-worker-p40.log, local-worker-worker-reasoning-p40.log, local-worker-worker-reasoning.log, local-worker-worker-rx580.log, local-worker-worker-tuner.log, local-worker-worker-uiconf.log

Ornith workers (2): ornith-worker-worker-1.log, ornith-worker-worker-reasoning.log

Plugins (5): plugin-agent-manager-chat-plugin.log, plugin-agent-manager-hardware-goatmon-plugin.log, plugin-characterforge.log, plugin-featureforge.log, plugin-gpu-broker.log

## Timeout match (1)

| File | Match | Notes |
|---|---|---|
| local-worker-worker-once1797763059987.log | ollama-request-timeout, 1 recent match | The check reported the match as recent. The match's own timestamp and line number were not extracted in this pass. The file's epoch suffix points to about 2026-12-20 10:37 UTC, so this run is several days old. No log text is copied. |

## Next (later work, not done here)

1. Dead-process-check restart path: decide whether `worker-once` ids should get a restart target. Right now a stale one gets a log-only `flag`, so nothing restarts it. Fix this only after confirming the lane definitions.
2. Alerting: report restart failures and `flag` actions for worker ids to a person. This is not built yet.

Scope: this report was written from the evidence list and from src/dead-process-check.js only. No process was run, restarted or killed, and no log body was read.
