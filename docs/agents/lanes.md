# Lanes: adding a GPU is one registry entry

A **lane** is one worker process on one GPU endpoint, named for the GPU (`worker-3090`, `worker-p40`, `worker-rx580`). Since 2026-10-17 lanes are
**data**: `src/lanes.js` builds every lane definition, and `scripts/launch.sh`, the watchdog's restart rule (`src/dead-process-check.js`), the claim
loop (`src/next-claimable-task.js`), the GPU arbiter guard (`src/lib/ollama-lock-key.js`) and the dashboard (`app.worker_lane_defs()`,
`chat_preempt.py`) all read that one module. (History: until then each new GPU needed its own special case in six files; adding grimm's RX 580 made
that the thing to remove.)

## Where lanes come from, in order

1. **The host lane**, always. Named from `AGENT_MANAGER_LOCAL_GPU`, else the first `nvidia-smi` GPU, else `local`.
2. **The legacy P40 lane** `worker-p40`, when both `AGENT_MANAGER_P40_OLLAMA_URL` and `AGENT_MANAGER_P40_MODEL` are set. Unchanged behaviour for
   existing installs. It can also be declared in the registry (the registry entry then replaces it).
3. **The lanes registry**: the JSON file at `AGENT_MANAGER_LANES_PATH` (default `<repo>/lanes.json`, gitignored; absent = no extra lanes).
   Copy `lanes.example.json` to start. A bare array, or `{"lanes": [...]}`.

## Adding a GPU (the whole procedure)

1. Run Ollama on that machine, reachable from this one (a tailnet address is fine). Pull the model it should serve. On a small card also set
   `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` on that Ollama (halves the context's memory) and size `numCtx` to fit (see below).
2. Add an entry to `lanes.json`:

   ```json
   { "gpu": "rx580", "ollamaUrl": "http://100.96.112.78:11434", "model": "qwen3-vl:8b-instruct",
     "taskClasses": ["brain_dump_sort", "change_review"] }
   ```
3. **Restart the pipeline** (`launch.sh`) so the lane is started. The watchdog only restarts lanes that already have a heartbeat; a lane that has
   never run is started by `launch.sh`. Lane env is frozen when a worker launches, so editing `lanes.json` never changes a running lane.
4. Check the Workers tab shows the new `worker-<gpu>` lane with a recent heartbeat.

## Entry fields

| field | required | meaning |
|---|---|---|
| `gpu` | yes | slug; the lane id defaults to `worker-<gpu>` |
| `ollamaUrl` | yes | `http(s)` endpoint of that GPU's Ollama (also the GPU arbiter's serialization key) |
| `model` | yes | becomes the lane's `LOCAL_MODEL` |
| `id` | no | override; must match `^worker-[a-z0-9]+$`. An id equal to an earlier lane **replaces** it (never the host lane) |
| `enabled` | no | `false` keeps the entry on file but launches nothing |
| `numCtx` | no | whole number 2048..131072: the one `num_ctx` this lane's calls use. **Set it for any card smaller than the 24 GB ones**: the pipeline pins `49152` (sized for the 3090/P40) and an 8 GB card cannot hold that next to an 8B model. Measured on an RX 580 8 GB, qwen3-vl:8b: `49152` -> 10.6 tok/s at 80% GPU; `16384` -> 26.2 tok/s at 100% GPU (with a q8 KV cache; f16 KV: 8.0 tok/s at `49152`). It is exported as `AGENT_MANAGER_LANE_NUM_CTX` to that lane's processes only |
| `numBatch` | no | whole number 32..8192: the `num_batch` (prompt-processing batch) this lane's calls use, exported as `AGENT_MANAGER_LANE_NUM_BATCH` to that lane only. Absent = Ollama's default. Measured on the RX 580 (qwen3-vl:8b, Vulkan, q8 KV, 4.4k-token prompt): default 26 tok/s prompt processing (169 s before the first token); **1024 -> 178 tok/s (26 s)** with generation unchanged at 25 tok/s; 2048 -> 177 tok/s but generation halves to 13; 256 -> 34. Flash attention and the q8 KV cache are NOT the cause (f16 KV was slower on both) |
| `taskClasses` | no for cloud lanes, yes for script lanes | allowlist of task **source** names (`brain_dump_sort`, `change_review`, `observability_review`, `staleness_audit`, ...). Ollama lanes: absent = claims any task. **Cloud lanes: allowlist optional**: absent or `null` = any task source; a non-empty array is an allowlist. **Script lanes still require** a non-empty array (absent or `null` skips the entry). If present as an array it must be non-empty |
| `reviews` | no | cloud lanes only, optional boolean, default `true`. Carried on the lane object (`reviews`); absent on script and Ollama lanes. A non-boolean value drops the entry with a warning. Nothing reads it yet |
| `preempt` | no | `always` \| `age-gated` \| `never` (default `never`): whether an interactive chat turn may kill this lane's in-flight call. Only the host lane is `always`: the chat takes over the host GPU only |
| `tier` | no | positive number, billions of parameters. Defaults to the size parsed from `model` (`qwen3-vl:8b-instruct` -> 8); set it when the tag carries no size. Capability routing only compares tiers; a lane with an unknown tier is never reserved around |
| `reserve` | no | `"auto"` (default: this lane is reserved for a source once the capability ledger shows it handles it), `"always"` (reserved for everything in its `taskClasses`, no evidence needed), or `false` (never reserve work for this lane) |
| `reviewer` | no | `true` also runs a **review daemon** on this lane's GPU (`reviewer-<gpu>`, `scripts/review-runner.sh`), so its three CONFIRM/DENY votes go to this lane's Ollama instead of queueing behind the host GPU. Default `false`. The host lane always has the plain `reviewer`; the legacy P40 lane (not in the registry) opts in with `AGENT_MANAGER_P40_REVIEWER=true` in `agent-manager.env`. Needs a pipeline restart. See "Review daemons" below |
| `provider` | no | `ollama` (default), `cloud` or `script`. A **cloud lane** points at the cloud-providers gateway instead of a GPU and takes an optional `taskClasses` allowlist (see the `taskClasses` row; absent = any task source); it also requires `preempt` `never`, cannot have `reviewer: true`, and ignores `numCtx` / `numBatch`. Billing is the subscription adapter only (`claude-subscription` provider, no API key); the dial (`src/cloud-dial.js`) controls how many cloud lanes run. See `docs/agents/cloud-lane.md` A **script lane** (`script`, 2026-11-02) runs a script handler instead of a model: it is bounded like a cloud lane (non-empty `taskClasses`, `preempt` `never`, no reviewer, `numCtx`/`numBatch` ignored), `model` is optional (default `script`), and `ollamaUrl` is the service the script talks to; it is never health-probed, Forge-leased or offered to chat. |
| `slow` | no | `true` for a categorically slower endpoint (the P40 is the model case): longer per-call timeout ceiling and watchdog zombie threshold, so a slow-but-alive lane is not killed mid-call. Default `false` |

## Behaviours worth knowing

- **Fail closed.** A bad file, or an entry with a missing/invalid field, never creates a lane (and never widens one); the problem is written to
  stderr once per process and the other lanes carry on. Two lanes on one Ollama endpoint are refused (one GPU, one lock).
- **`taskClasses` is enforced where claims happen** (`pickClaimableTasks`). An operator pin to the lane (Workers tab "assign") bypasses it, as it
  bypasses lane avoidance. A task whose source cannot be resolved is never offered to a restricted lane.
- **A restricted lane with nothing allowlisted pending claims nothing**; it never falls back to the rest of the queue. That is the point.
- The preferred-lane rule (the first lane in the list gets a lone task for `AGENT_MANAGER_LANE_PREFERENCE_GRACE_SECS`) still applies, so
  registry lanes come after the host lane (and the legacy P40) in claim preference.
- `generation-throttle.js` counts every live lane when deciding how many tasks may be in flight, so a restricted lane raises that count even
  though it can only take some tasks. Revisit if a tiny lane starts causing over-generation.
- The reviewer's CONFIRM/DENY votes and other non-task model calls use the process's own `OLLAMA_URL`; they are **not** routed to lanes.

## Capability routing (`src/capability-routing.js`)

A bigger-tier lane leaves a task alone while a **lower-tier** lane that has proven itself on that task's source is alive, for at most
`AGENT_MANAGER_RESERVATION_GRACE_SECS` (default 300). "Proven" = the capability ledger scorecard (`src/capability-ledger.js`) shows at least
`AGENT_MANAGER_CAPABILITY_MIN_ATTEMPTS` (8) attempts and a success-rate lower bound within `AGENT_MANAGER_CAPABILITY_MARGIN` (0.10) of the best larger
tier's (or, with no larger-tier data, a success rate of at least `AGENT_MANAGER_CAPABILITY_MIN_OK_RATE`, 0.85), or the lane says `reserve: "always"`.
Human-queued and premium tasks, operator pins, and tasks that already failed on the small lane (`avoidLanes`) are never held.

`AGENT_MANAGER_CAPABILITY_ROUTING` = `shadow` (default: decide and log one `reservation` line per task/lane/holder to the pipeline-history log, change
nothing), `enforce`, or `off`. Design and rollout: `docs/design-notes/capability-routing-and-benchmarking.md`. `launch.sh` exports
`AGENT_MANAGER_HOST_LOCAL_MODEL` so the host lane's tier is known inside remote-lane workers.

### Lane health

`src/lane-health.js` (run from the watchdog tick, in the background) sends each **idle** lane's endpoint one tiny fixed generation about every 10 minutes
(`AGENT_MANAGER_LANE_HEALTH_INTERVAL_SECS`, 600) and records tokens/s in `<instances>/lane-health.<lane>.json` and as a `lane-health` pipeline-history
line. A lane is **degraded** when its latest probe failed or ran below `AGENT_MANAGER_LANE_HEALTH_MIN_FRACTION` (0.5) of its own 75th-percentile
baseline. Why it exists: on 2026-10-17 the RX 580's memory clock stuck at 300 MHz (0.6 instead of 26 tok/s) and three timeouts looked like a task that
was too big for the 8B. Consumers: reservation and probing never use a degraded lane; `capability-debrief-bundle.js` marks clusters that ran on a
degraded lane as hardware suspects and keeps them out of the debrief queue. `AGENT_MANAGER_LANE_HEALTH=off` disables. CLI: `node src/lane-health.js --status`.
The capability ledger also records each attempt's own `tps` (from calls that returned) and the scorecard shows its median.

### Probing

So smaller lanes keep getting tried on work they have not proven, a **restricted lane** (one with `taskClasses`) is also offered a deterministic fraction
(`AGENT_MANAGER_PROBE_FRACTION`, default 0.10; the choice is a hash of task id and lane, so it is stable across ticks) of **eligible** tasks outside its
allowlist, one per claim call. Eligible = not human-queued, premium, pinned or `adhoc`, and the source's registration does not say `probe: false`. A
lane that already passes the gate for a source gets reservation instead; a source pauses for a lane after `AGENT_MANAGER_PROBE_MAX_FAIL_STREAK`
(3) consecutive failed attempts there. While a probe task is waiting and the small lane is idle, bigger lanes hold it for the reservation grace.
A probe that fails escalates (below). Governed by the same `AGENT_MANAGER_CAPABILITY_ROUTING` switch: in `shadow` (default) it only logs `would-probe`
lines. Next: the probe debrief (`docs/design-notes/capability-routing-and-benchmarking.md` section 5a).

### Escalation

A draft attempt that ends in a **timeout, degenerate output or a hard error** on a lane that has a bigger-tier lane above it stamps that lane onto
the task's `avoidLanes` (the same mechanism plan-degenerate blocks already used) and writes a `lane-escalated` history event, so the retry goes
to a larger lane instead of looping on the small one. A reviewer rejection is not an escalation. `AGENT_MANAGER_LANE_ESCALATION=off` disables it.
Needs known tiers on both lanes; the biggest lane never escalates. Caveat: `avoidLanes` is per task and permanent, so a task escalated off the
8B waits for a bigger lane even if none is currently alive.

## Pinned lanes

A **pin** puts one pending task on an otherwise-off cloud lane for that task only: the lane's gateway and the lane's switch go on, and both go off again once the task has left the lane. The code is `src/pinned-lane.js`. The gateway is started and stopped by `src/gateway-control.js`, and the lane's own switch is `src/worker-switch.js`. Only a `provider: cloud` lane can be pinned, and each lane holds at most one pinned task.

**Pin order** (`pinTaskToLane`, and the header comment of `src/pinned-lane.js`). The order is fixed so that a failure part-way leaves the lane off:

1. Checks, with nothing changed: the lane is a cloud lane whose switch is off, no other pin exists for it, the task is in `queue/pending/` (or `queue/adhoc/` or `queue/review/`) and is not pinned to another lane, and a gateway unit serves the lane.
2. Write the pin record `<pinsDir>/<lane>.json` (default `~/.local/state/agent-manager/pinned-lanes/`).
3. Start the gateway unless it already runs. On failure, settle the pin (the lane was never switched on) and throw.
4. Stamp `pinnedWorker` on the task.
5. Switch the lane on, last.

**Gateway unit** (`gatewayUnitFor` in `src/gateway-control.js`). `LANE_GATEWAY_MAP` in `src/lane-gateway-map.js` is checked first. Otherwise the unit is the one among `cloud-providers-gw<N>.service` and `am-cloud-gateway<N>.service` in `~/.config/systemd/user` (or `AGENT_MANAGER_SYSTEMD_USER_DIR`) whose `Environment=CLOUD_PROVIDERS_PORT=` equals the port of the lane's `ollamaUrl`. If there is no such unit, the pin is refused. The unit is driven with `systemctl --user start|stop|is-active` through `execFileSync`, with no shell. `startGateway` and `stopGateway` return `{ ok, active, error? }` and never throw.

**Waiting, working, left** (`taskPosition`):

- **waiting**: the task is in `pending/` or in `review/`, stamped `pinnedWorker` with the lane's id. The header comment mentions only `pending/`; the code also counts `review/`.
- **working**: the task file is in `queue/drafting/<lane>/`.
- **left**: none of the above (it went to review, was split, archived, claimed by another lane, or unpinned).

**Settling** (`settlePin` / `settlePins`). Only a pin whose task is `left` is settled. The order is: switch the lane off first (it stops claiming), then stop the gateway (only when this pin started it), then delete the record. A gateway that will not stop keeps its record, so the next settle tries again; the lane is already off by then. Waiting and working pins are left alone.

**When settling runs.** `src/pinned-lane.js` has no timer, interval or count. `settlePins` is called from two places: the node heartbeat, through `feedLanes` in `src/node-lane-feed.js` (run by `src/node-heartbeat.js` only when `AGENT_MANAGER_LANE_FEED` is `on`), and from `src/pinned-lane-cli.js settle`. Settling therefore happens on a heartbeat or a manual CLI call, not on queue or task-state events. `src/task-state-hook.js` only records the lifecycle through the `onSettled` callback.

## The P40 VM's memory

The P40 lane's `llama-server` runs in a libvirt VM with the card passed through, so its RAM is pinned and the virtio balloon cannot hand it back to the host. The virtio-mem design, the pre-checks, the operator runbook and the rollback are in `docs/agents/p40-vm-memory.md` (tooling in `scripts/p40-vm-memory/`).

## ornith:35b memory (measured 2026-10-27)

Source for constants in `scripts/provision-node.sh`.

| Metric | Value |
|---|---|
| Weights (on disk) | 21.2 GB |
| Loaded VRAM (num_ctx 49152) | 22.1 GB |
| Total system RAM (RTX 3090, 24 GB card) | 24.6 GB |
| Total system RAM (Tesla P40, 24 GB card) | 23.0 GB (21.3 GB used) |
| Per-context cost | ~0.9 GB |
| Two-context estimate | ~23.0 GB |

Notes:
- On the RTX 3090 the model uses 22.1 GB of VRAM at `num_ctx=49152`, leaving 2.5 GB headroom before the 24.6 GB total system footprint.
- On the Tesla P40 the same model uses 21.3 GB of VRAM (23.0 GB total system), with ~0.9 GB per additional context.
- `scripts/provision-node.sh` derives `ORNITH_35B_HEADROOM_MIB=1024` from this measured per-context cost.

## Review daemons (2026-10-18)

Reviews (the three-vote gate in `src/review-task.js`) used to run on ONE daemon on the host GPU, queueing behind the host lane's drafts; the 3090 is the busiest card, and
a review waiting behind it can hit the 5-minute per-call limit (seen on the first task a grimm-driven session pushed through review). A lane with `reviewer: true` (or
`AGENT_MANAGER_P40_REVIEWER=true` for the P40) also gets its own `review-runner.sh` daemon, `reviewer-<gpu>`, started by `launch.sh` and restarted by the watchdog
(`restartTargetFor`) with that lane's Ollama env, shown in the Workers tab through `app.reviewer_instance_ids()`.

- **No double reviews:** the daemons share `queue/review/`, so each item is **claimed** (an atomic `mkdir` under `<instances>/review-claims/`, owner pid recorded) before it is
  reviewed and kept until the next item starts, so it outlives the approve/block move. A claim whose owner is dead, or that is older than 3 h, is taken over.
- **What it does not do:** one review still runs its three votes on ONE GPU (the claimer's); it parallelises across tasks, not within one. The P40 is ~3x slower than
  the 3090 per token, so a task claimed by the P40 reviewer finishes later than it would have on a free 3090: the gain is throughput when the 3090 reviewer is busy, not latency.
- **Single-flight locks** are keyed by the Ollama ENDPOINT (`ollama-<host>-<port>`, `localOllamaLockKey()` in `src/lib/ollama-lock-key.js`), the same key worker drafts use through
  `gpu-arbiter.js`, so a lane's worker and its reviewer take turns on one GPU ("one role per cycle per lane") while lanes on different endpoints never wait for each other, whatever
  model tag they run. The review daemon gets the key from `review_lock_key()` in `scripts/review-runner.sh` (it was the model name until 2026-10-21, a different lockfile for the same
  GPU: `worker-p40` and `reviewer-p40` overlapped and the P40 VM's llama-server was OOM-killed). `scripts/review-runner-lock-key.test.js` guards it.
- **Priority:** the arbiter class of a review outranks a draft on the same endpoint, so on the P40 a review goes before a waiting `worker-p40` draft, as on the 3090.
- **Arbiter hold (drafts only):** `node scripts/gpu-arbiter-cli.js hold --key <endpoint key> --pid <its pid> [--cls review] [--task ID]` takes an arbiter place ticket for a process that is not a lane, released when that pid exits, on SIGTERM, or on a higher class's cancel-below; `status --key K` lists it under `reserved`, and each start/release is a `gpu-hold` line in `pipeline-history.log`. Only callers that take arbiter tickets wait behind it, which today means drafts; reviews take none (see below), and a draft lane still claims and then waits the 600 s arbiter deadline. To reserve a card, use the endpoint-scoped lease below.

## Endpoint-scoped GPU lease (2026-10-18)

The Forge-family lease (`~/.local/state/agent-manager/comfyui-lease.json`, see the GPU broker repo's `Docs/GPU_FAMILY_PROTOCOL.md` (`agent-manager-gpu-broker`)) is how anything outside the pipeline takes a
card from it. While a fresh lease is held, `local-client.js` refuses to START a model call (`ForgePauseError`, "paused, not failed": no retry, no failure count), and
`local-worker.sh` / `review-runner.sh` yield their ticks. That covers drafts, the reviewer's votes and every other `local-client.js` caller. It does **not** go through
the gpu-arbiter: a reviewer vote takes no arbiter ticket, so an arbiter place ticket (`holdPlace`) holds off drafts only. Use the lease to reserve a card.

A lease may now be **scoped to some cards**, so a plugin that reserves one card (a KaggleForge eval on the P40) does not pause the lanes on the others:

```json
{ "holder": "kaggleforge", "family": "forge", "owner": "KAG-gemma-dev-0009", "endpoints": ["http://192.168.122.29:11434"],
  "acquiredAt": "2026-10-18T09:00:00Z", "refreshedAt": "2026-10-18T09:00:20Z" }
```

- **`endpoints`** is optional. Absent or empty = the whole pipeline, exactly as before (PromptForge's lease has no such field and is unchanged). Present = only calls to those
  Ollama URLs are held off. Matching is `host:port`; `localhost`, `127.0.0.1` and `::1` are one host; a missing port means 11434. A caller whose own URL cannot be parsed stays held.
- **Who checks it:** `gpu-guard.js` `leaseHeldFor(url)` (used by `local-client.js` with the lane's `OLLAMA_URL`, and by `lane-health.js`, which skips a leased card so a probe
  does not reload the model the holder evicted); the shell twin `comfyui_lease_held [url]` in `agent-manager-common.sh` (the daemons pass `${OLLAMA_URL:-http://localhost:11434}`),
  which calls the same JS function so the rule exists once. `comfyuiLeaseHeld()` / `comfyui_lease_held` with no argument keep the old meaning: any fresh lease = held.
- **Freshness is unchanged:** `refreshedAt` within 90 s and `acquiredAt` within 900 s (`AGENT_MANAGER_COMFY_LEASE_TTL_S` / `_MAX_S`). The holder must renew **both** timestamps
  about every 20 s, as PromptForge's keeper does, or the 900 s ceiling ends the lease. Kill switch: `AGENT_MANAGER_FORGE_PAUSE=off`.
- **One file, one holder.** Do not write over a fresh lease whose `holder` is someone else. PromptForge's `lease_intact()` ends its own session when the holder changes. The
  holder must treat the file disappearing, or its `holder` changing, as preemption and get off the card.
- **Pipeline start wins.** `scripts/launch.sh` deletes the lease on an explicit pipeline start, scoped or not. A holder that finds its lease gone must stop, not rewrite it.
- **Done outside this repo (2026-10-23):** the GPU broker repo's `Docs/GPU_FAMILY_PROTOCOL.md` describes `endpoints` and the holder rule. KaggleForge's runner (`server/gpu_lease.py`) is the first writer.
- **Not true as written elsewhere in this file:** the "Review daemons" section says a review's arbiter class outranks a draft on the same endpoint. Reviews take no arbiter
  ticket (`review-task.js` and `local-client.js` never call the arbiter), so that priority does not exist; the lease is what holds a review off.

## When a lane's endpoint is down (2026-10-23)

**What the pipeline does.** `scripts/local-worker.sh` probes the lane's Ollama endpoint (`GET /api/version`, any HTTP answer counts) at the top of every tick. While it
does not answer the lane claims and resumes nothing, writes a heartbeat with pass `endpoint-unreachable` (status `idle`), logs `Ollama endpoint ... is not answering` on the
first down tick and every 20th, and re-probes every `AGENT_MANAGER_ENDPOINT_DOWN_PAUSE_S` (default `ORC_TICK_SECS`, which `orc-common.sh` pins to 30). It resumes by itself and
logs `answers again`. `AGENT_MANAGER_ENDPOINT_PROBE=off` disables it. Before this (grimm hard reset, 2026-10-23) a dead endpoint made the lane resume and claim tasks that could only
fail: 540 failed ticks in 12 h and six tasks parked in `blocked/`. Tasks parked that way earlier are requeued once by the known-fixed entry `lane-endpoint-outage-parked`
(`src/known-fixed-failures.js`), and only when the endpoint they name answers.

**Finding the cause (the RX 580 on grimm).** `~/.local/state/agent-manager/logs/worker-rx580.log`, then `curl http://100.96.112.78:11434/api/version`, `tailscale ping grimm-linux`,
and over `ssh grimm`: `systemctl status ollama`, `systemctl --failed`, `journalctl -k -b 0 | grep ntfs`. The 2026-10-23 cause: grimm hard-reset, `/workspace` (NTFS, the models'
disk) came back dirty, `ntfs3` refused to mount it (`volume is dirty and "force" flag is not set`), and `ollama.service` (`RequiresMountsFor=/workspace`) never started.

**What is installed on grimm (outside this repo).** `/etc/fstab` mounts `/workspace` with `force` (the driver replays the journal instead of refusing; original in
`/etc/fstab.bak-2026-10-23-before-ntfs-force`), and `ollama-ensure.timer` runs `/usr/local/sbin/ollama-ensure.sh` every 3 minutes (and 90 s after boot): if `ollama.service` is not
active it mounts `/workspace` and starts it, logging to the journal (`journalctl -t ollama-ensure`). A real `chkdsk` from Windows is still worth doing when convenient.

## Switching a worker off

Any worker lane (`worker-<gpu>`, including `worker-cloud`) can be switched off by the operator and back on without restarting the pipeline. This exists mostly for the cloud lane, which draws on a subscription allowance, but it works for every lane.

- **State** is one marker file per worker in a global directory: `$HOME/.local/state/agent-manager/disabled-workers/<id>` (override with `AGENT_MANAGER_DISABLED_WORKERS_DIR`). Because it is global it survives pipeline restarts and a change of active project. `src/worker-switch.js` owns the rule (`switchDir`, `isDisabled`, `setDisabled`, `listDisabled`) and has a CLI: `node src/worker-switch.js disable|enable <id>`, `is-disabled <id>` (exit 0 when off), `list`, `dir`. Only ids matching `worker-<letters or digits>` are accepted.
- **What an off worker does.** `scripts/local-worker.sh` checks the switch first thing each tick (`worker_switched_off` in `scripts/agent-manager-common.sh`). A switched-off worker claims, resumes and borrows nothing, writes a heartbeat with status `disabled`, and sleeps (`AGENT_MANAGER_SWITCHED_OFF_PAUSE_S` overrides the pause, default the tick interval). The process stays alive, so the watchdog needs no change, and it prints one line when it goes off and one when it comes back.
- **In-flight work finishes first.** The check is once per tick, so a task already being drafted completes; a task already in `drafting/` waits there until the worker is switched back on. An operator pin to an off worker simply waits too.
- **A disabled lane counts as not alive** (`laneAliveFromHeartbeat` in `src/capability-routing.js`), so lane avoidance and capability reservation never steer a task to a lane that will not claim it. Turning off the only other lane therefore cannot strand a task.
- **Fails open.** If the switch cannot be read (node missing, bad directory) the worker is treated as on: a broken switch must never stall the pipeline.
- **Dashboard API.** `GET /api/instances` marks every worker lane with `switchable: true` and `disabled: true|false` (reviewers and the watchdog carry neither key); a worker switched off while it is still finishing a task shows its real status with `disabled: true`, and once idle its status is `disabled`. `POST /api/instances/<id>/enabled` with `{"enabled": true|false}` switches one worker (`python/dashboard/worker_switch.py` shells out to the node CLI so the rule lives once): 400 for a bad body or a non-worker id, 404 when switching OFF an id that is not a defined lane, always allowed when switching ON (clears a stale marker). The route only writes or removes the marker; it never starts, stops or restarts the pipeline.
- **Workers tab button.** Every worker card has a **Turn off** / **Turn on** button (`python/dashboard/static/js/worker-switch-ui.js`; reviewers and the watchdog have none). Off dims the card. A worker that is still on a task shows **turning off after this task** and finishes it; an idle one shows **turning off…** until its next tick (seconds), then its status badge reads `disabled`. **Turn on** takes effect within about one tick, and the worker logs that it is back on. The button appears after the dashboard restarts onto code that has it (the Werkzeug reloader does that on its own when the Python files change). Failures show a toast with the server's reason.

Spec for the Workers tab list view when several cloud workers are offline or disabled: the view shows at most one offline or disabled cloud (Haiku) worker or cloud reviewer row, the first one in natural lane order. The other offline or disabled cloud rows are hidden behind a `+N more offline hidden` note, and hovering that note lists the hidden ids. The kept row's **Turn on** button is the add-one-more control: pressing it enables one more hidden lane. This collapse is display-only and does not change any switch state, the marker files or the pipeline. `/api/instances` is unchanged and still returns every worker lane with its `switchable` and `disabled` fields.

**Follow-ups:**
- **Workers graph view.** The python-side `workflow-graph-view.js` should apply the same one-offline-cloud-row rule.
- **Merge workers and reviewers.** Merge the worker and reviewer lists; touches `scripts/review-runner.sh`, `src/review-task.js`, `src/lanes.js`, and the Workers tab.

## Pausing a machine (2026-11-11)

Besides the per-worker switch, two machine-wide pauses exist so a whole machine can stop claiming work, for example while someone is using the site that runs on it. They are marker files in the same directory as the per-worker switch: `_pause-node` (this machine) and `_pause-global` (the whole system; other machines receive it through their heartbeat reply, a later piece of the multi-node plan). The leading underscore means they can never be a worker id, so nothing that lists switched-off workers sees them.

- **Content.** One JSON object `{scope, reason, source, setAt, expiresAt}`. `source` says who set it (`operator`, `dashboard`, `site-traffic`, `wok`); whoever clears a pause on behalf of an automatic source should clear only a marker with that source.
- **Effect.** `isDisabled(id)` in `src/worker-switch.js` is true for every worker lane when either pause is active, so `scripts/local-worker.sh` needs no change: a paused machine's workers claim nothing, heartbeat `disabled`, and finish any task already in flight. The reviewers, the apply loop and the watchdog are not worker lanes and keep running.
- **Expires and fails open.** A pause with an `expiresAt` in the past counts as not paused, and so does a missing, unreadable or malformed marker. An automatic source sets a short expiry and refreshes it, so a dead monitor can never leave a machine paused.
- **Dashboard.** `GET /api/pause` (read in-process, never starts node), `POST /api/pause/<node|global>` with `{reason?, ttlMin?}` (source is recorded as `dashboard`) and `POST /api/resume/<node|global>`; the Workers tab shows a bar with **Pause this machine** / **Pause everything** (and the matching Resume buttons, with a note of who set the pause, why and until when) above the worker cards in both the list and the graph view. 'Pause everything' writes the local `_pause-global` marker; other machines receive it through their heartbeat reply (a later piece).
- **CLI.** `node src/worker-switch.js pause <node|global> [--reason <text>] [--source <text>] [--ttl-min <n>]`, `resume <node|global>`, `pause-status` (JSON `{node, global, workers}`).

## Model overrides, model swaps and the health probe (2026-10-27)

The Workers tab (and `POST /api/worker-models/<instance>`) can override the model one instance uses; it applies from that instance's next tick, no restart.
- **Clearing an override restores the launch-time model.** `scripts/local-worker.sh` and `scripts/review-runner.sh` remember the model they were launched with
  in `AGENT_MANAGER_BASE_LOCAL_MODEL` (set once, inherited by the `--once` children a daemon spawns) and set `LOCAL_MODEL` from `effective_local_model`
  (`agent-manager-common.sh`) every tick. Before, a removed override left the last one exported and the lane kept asking for the overridden model.
- **The lane registry follows the override.** `getLanes()` (process environment only) replaces a lane's `model` and `tier` with its override
  (`registeredModel` keeps the registered one), so the health probe, capability routing and tier lookups judge the model that is really running.
- **A model swap is not a dead lane.** Cold loads from the HDD are slow: `ornith:35b` took 467-492 s (`load_duration`), the dense 27B about 107 s, against a 90 s
  probe timeout (`AGENT_MANAGER_LANE_HEALTH_TIMEOUT_SECS`) and a 300 s Ollama request timeout. `src/lane-health.js` therefore never probes over a different
  resident model (it would evict it), and a probe that fails while its model is not resident afterwards is recorded as inconclusive (no sample, no degraded
  verdict, retried after the normal interval). A failure with the model resident, or with the endpoint unreachable, still degrades the lane.
- **Two big models cannot share the 3090.** A trial of another model needs the worker AND the host `reviewer` on it (they share one Ollama), the chat and Forge
  sessions off the card (both evict it), and the old model unloaded explicitly (`keep_alive: 0`): `OLLAMA_KEEP_ALIVE=-1` pins it.

## Script-handled sources (2026-11-02)

A task source whose work is a script rather than a model-drafted diff (a tuning experiment, an archive, a ledger line) registers a handler with
`registerScriptHandler(sourceName, fn)` (`src/script-handler-registry.js`; `fn(task, ctx)` returns `{outcome, summary, detail?}`, throwing is allowed).
`draftTask()` in `src/local-draft.js` looks the handler up right after the pre-dispatch gate and BEFORE any draft attempt or model call. On success the
result is stored on the task (`task.scriptResult`), the task gets `terminalDisposition: 'recorded'` and returns `{succeeded: true, recorded: true}`;
`scripts/local-worker.sh` then moves it to `queue/done/` (blocked and needs-clarification keep priority). On a throw the draft fails with
`script handler failed: <message>` and the worker's normal draft-failure accounting applies. A source with no handler is untouched.

`recorded` is a terminal, stable disposition and releases `dependsOn` edges like `noop`. The lane that claims such tasks is a registry entry with
`provider: "script"` (no model, no reviewer; see the entry-fields table); `lanes.example.json` ships a disabled example. The plugin that owns the source (llm-tuner's `tuning_experiment`) registers the handler and the lane's `taskClasses` names that source. Tests:
`src/script-handler-registry.test.js`, `src/local-draft-script-handler.test.js`, `scripts/local-worker-recorded.test.js`.

## Tests

`src/worker-model-override.test.js`, `scripts/model-override-reset.test.js` (override read, effective model, restore on clear), `src/lanes.test.js` (registry parsing, validation, fail-closed, id/endpoint collisions, CLI), `src/next-claimable-task.test.js` (allowlist),
`scripts/gpu-arbiter-cli-endpoint.test.js` (remote-lane guard), `scripts/gpu-arbiter-cli.test.js` (hold lifecycle), `src/gpu-guard.test.js` + `scripts/comfyui-lease-endpoint.test.js` (endpoint-scoped lease, shell/JS parity), `python/dashboard/test_chat_preempt.py` + `test_expected_instances.py`
(dashboard parity and preemption sets).
