# The cloud lane: extra throughput for adhoc tasks on Claude Haiku

A **cloud lane** is a [lane](lanes.md) whose endpoint is not a GPU but the **cloud-providers gateway**: a small private service (the repo `Grimmethy/cloud-providers`, checked out at `/media/model-cache/github/cloud-providers`) that speaks the Ollama HTTP API on `127.0.0.1:7450` and forwards each call to a cloud model, Claude Haiku (`claude-haiku-5-5`) by default. Workers only ever talk the Ollama protocol (`/api/generate`, `/api/chat`), so a cloud lane needs no new claim code: it is an ordinary `lanes.json` entry whose `ollamaUrl` is the gateway.

It exists for one reason: **extra throughput for `adhoc` tasks**. Nothing else.

## The design rule: explicit and bounded

- **A cloud lane is a `lanes.json` entry with `"provider": "cloud"` and a mandatory `taskClasses` allowlist**, conventionally `["adhoc"]`. `src/lanes.js` drops a cloud entry that has no allowlist (or an empty one), so a cloud lane can never claim "anything". It also drops one with a `preempt` other than `never` or with `reviewer: true`, and ignores `numCtx` / `numBatch` (they describe a GPU).
- **It is never an overflow path.** A task that fails on a local lane is not sent to the cloud lane. Capability routing and lane escalation both need a known tier, and a cloud model name has none, so a cloud lane is never "a bigger lane". The only way a task reaches it is by being an allowlisted source that the lane claims like any other lane.
- **Hygiene scan sources are deliberately not on it.** `function_length_review`, `observability_review`, `performance_review`, `change_review` and the like are being atomized so that the RX 580 lane handles them; a cloud model would be overkill there and would spend money for nothing. Keep them off the allowlist.
- **It must not change claim order or throttle local lanes.** Nothing about priority, premium rotation or the local lanes' behaviour changes when a cloud lane is added.

## Why this is not the old subscription path

A task source can still be switched to Claude with `AGENT_MANAGER_CLAUDE_SOURCES` (`src/model-provider.js` -> `src/claude-client.js`, with the `python/dashboard/routes/claude_settings.py` settings), but that path is deliberately dialed back and fully optional. It was dialed back because its mere existence made the previous Claude lean on the subscription instead of building tasks that fit a smaller model. The owner's rule: *"Always break the task down rather than switching to a subscription model."*

The cloud lane differs on purpose: it is a **separate lane**, never a per-source provider switch; it needs an explicit `lanes.json` entry; it is bounded by an allowlist; and it never takes over a source that local lanes can do. Do not use `AGENT_MANAGER_CLAUDE_SOURCES` to route work to it.

## Billing: API key by default, subscription only if the owner confirms

- **API key (the default and the supported route).** The gateway's `anthropic-api` provider reads `ANTHROPIC_API_KEY` from the environment of the gateway process and bills the metered API. Put the key in the environment the gateway is started from, **not** in `agent-manager.env` (that file is read into every daemon's environment).
- **Subscription adapter (off by default, owner-confirmed).** The `claude-subscription` provider runs `claude -p` on your logged-in Claude Pro or Max account instead of the metered API, so no API key is involved. It does nothing unless `CLOUD_SUBSCRIPTION_CONFIRMED=1` is set (together with the gateway's provider switch; the gateway README's "Subscription adapter" section lists them all) and the `claude` CLI is logged in: the gateway runs `claude auth status` at startup and refuses to start otherwise. `CLAUDE_CODE_OAUTH_TOKEN` is optional. Tool calls work, through a plain-text ACTION protocol that is best effort (one corrective retry): Agent Manager's real tool loop completed four live scenarios through it on a Pro login (read one file, read two files and sum them, a question needing no tool, find a secret under a subdirectory). The cost is subscription allowance, not money: each turn uses about 3,000 input tokens with six tools (mostly served from the CLI's cache) and takes 1 to 4 seconds, so heavy adhoc use can hit the plan's usage window, and its calls are recorded without a price, so the cost figures and the monthly cap never apply to them. Anthropic's Feb 2026 terms clarified that Free/Pro/Max OAuth tokens are for Claude Code and Claude.ai, so using them from other automated tooling may breach the consumer terms; API-key billing is the supported route. The child process never sees `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`.

## Spend: ledger, meter, cap

The gateway appends one line per call to `spend-ledger.jsonl` (counts and cost only, never prompt or response text) in the cloud-providers repo's `data/` directory (gitignored) and reports it at `GET /meter`.

- **Prices come from the owner.** Set `CLOUD_PRICE_IN_PER_MTOK` and `CLOUD_PRICE_OUT_PER_MTOK` (USD per million tokens). There is no built-in price table: without them every cost is null and the meter says "unpriced".
- **Optional monthly cap.** `CLOUD_MONTHLY_CAP_USD` with `CLOUD_CAP_MODE`: `warn` (default) still serves the call and marks the response with an `X-Cloud-Cap: exceeded` header; `hard` answers HTTP 429 without calling the provider. A cap set without prices cannot be evaluated, so it warns once at startup and is ignored. This is a spend guard on the cloud account; it never throttles local lanes.
- **Where you see it.** The Workers tab shows a **Cloud spend** panel under the worker cards (month to date, today, tokens, cost or the unpriced message, the cap and an amber "cap exceeded" marker), fed by `GET /api/cloud-meter` (`python/dashboard/routes/cloud_meter.py`, `python/dashboard/static/js/cloud-spend-panel.js`). The panel appears only when a cloud lane is configured, and says the gateway is not reachable when it is down.

## What a cloud lane skips

There is no GPU behind the gateway, so the GPU-only logic skips it (`isCloudEndpoint()` in `src/lanes.js`): a Forge lease never holds its endpoint (`leaseHeldFor` in `src/gpu-guard.js`), the host-VRAM headroom check does nothing for it, `src/lane-health.js` never probes it, and `src/chat-card.js` never offers it as a chat card. Host RAM pressure (`mem-guard`) still pauses its worker.

## Enabling it

1. **Start the gateway** from `/media/model-cache/github/cloud-providers` with `./run.sh`, with `ANTHROPIC_API_KEY` in its environment. (For the subscription instead, start it with `CLOUD_SUBSCRIPTION_CONFIRMED=1` and the provider switch set to `claude-subscription`, with no API key, while logged in to `claude`.) It listens on `127.0.0.1:7450` by default and always on loopback; the gateway README's "Running" section lists the port and model settings, and the price and cap variables above are optional.
2. **Add the lane.** Copy the cloud entry from `lanes.example.json` into your `lanes.json` and set `"enabled": true`:

   ```json
   { "gpu": "cloud", "provider": "cloud", "ollamaUrl": "http://127.0.0.1:7450", "model": "claude-haiku-5-5",
     "taskClasses": ["adhoc"], "preempt": "never", "enabled": true }
   ```

   The lane is `worker-cloud`. Restart the pipeline so `scripts/launch.sh` starts its worker.
3. **Check it.** The Workers tab shows `worker-cloud` and the Cloud spend panel; `curl http://127.0.0.1:7450/meter` shows the gateway's own view.
4. **Plugin registration is not done yet.** The gateway is not listed in `plugins.json` (a gitignored, per-install file), and the dashboard's add route needs a `register.js`, which the cloud-providers repo does not have yet; a follow-up task in that repo's pipeline adds a no-op one. Until it lands, start the gateway by hand as in step 1.

To turn it off, set `"enabled": false` on the entry and restart the pipeline.

## Pinning one task to a cloud lane (any registered project)

`src/pinned-lane.js` pins ONE pending or adhoc task to an otherwise-off cloud lane. `pinTaskToLane(taskId, laneId, { project })` works for a task in ANY project registered in `projects.json`, not only the active one: `project` is that project's repo root, and the pin uses its own `queue/`. A task in `queue/adhoc/` is moved to `queue/pending/` with the stamp, but only when its `dependsOn` predecessors are merged; a task already in `queue/pending/` is stamped in place. The lane then drafts it in that project, and the lane is on only for that pin.

## The lane switches off after drafting

The pin is temporary. `taskPosition()` reports `waiting` while the task is in pending/ stamped for the lane, `working` while it is in `queue/drafting/<lane>/`, and `left` otherwise. `settlePin()` and `settlePins()` settle a pin once it has left: the lane is switched off first, then the gateway this pin started is stopped, then the pin record is deleted. `unpinLane()` lets the operator take the pin back.

## Assigning to a local lane across registered projects

A local `worker-*` lane needs no gateway, so it is not pinned through `pinTaskToLane`. The dashboard route `POST /api/instances/<id>/assign-task` (`python/dashboard/routes/instances.py`) takes `taskId` and an optional `project` label. With `project`, the task is found in that registered project's queue; without it, in the active queue. The task is stamped `pinnedWorker` for that lane with an `operator-assigned` history event, and the lane's in-flight task is preempted if it has one.

## Refusal of unregistered projects

`pinTaskToLane` refuses a project that is not registered before it writes anything. The reason is returned as the thrown error:

```
project <path> is not registered in projects.json; the pin is refused
```

Nothing is written, the lane stays off, and no gateway is started. The assign-task route returns HTTP 404 for an unregistered project label and writes nothing. A pin is also refused when the lane is already on, already has a pinned task, or the task is pinned to another lane.

## What went wrong on the lane, and the budget check

Diagnosis from the lane's own records on 2026-11-11 (gateway at `http://127.0.0.1:7450`, tailnet address `100.80.1.14:7450`, worker log `~/.local/state/agent-manager/logs/local-worker-worker-cloud.log`, 825 KB; run log `GET /api/instances/worker-cloud/run-log`; the gateway ledger and `GET /meter`):

- **The gateway mostly worked.** Its ledger holds 177 calls, 176 of them ok, at an average of 12,271 input tokens per call; month to date 1145 calls, 15,142,254 tokens in and 1,543,201 out.
- **The lane ignored the gateway's 429.** The gateway enforces `tokenBudget` `perHour` 1,500,000 and answers HTTP 429 "hourly token budget reached" once it is spent. The lane's endpoint breaker (`ollama_endpoint_reachable`) counted ANY HTTP answer as alive, so it kept claiming tasks: 455 draft failures in the worker log are that 429, each one burning a task's infra requeue round.
- **Of the 30 run-log rows**, 24 are `OLLAMA_HTTP_ERROR`, 5 abandoned and 1 done.
- **91 liveness-probe 401s** are in the log; their cause is not established. The abandon reasons are not recorded anywhere yet.

The fix for the dominant failure: after the liveness answer, `ollama_endpoint_reachable` runs `node src/gateway-budget.js check <endpoint>`, which reads that endpoint's `/meter`. A spent budget exits 3, the breaker reads it as not ready, and the lane claims nothing until its next tick instead of failing drafts. It fails OPEN everywhere else: no `/meter` (a plain local Ollama answers 404), junk JSON, a timeout, or a budget of 0 (no cap) all count as ready. `AGENT_MANAGER_BUDGET_PROBE=off` turns the check off.

Once per budget episode (until the gateway's announced reset) it appends one line to `hits.jsonl` (when, the hourly budget, how much was used: the observed ceiling) and sends one summary-level notice (`src/notify.js`, key `cloud-budget-reached`). State lives in `AGENT_MANAGER_BUDGET_STATE_DIR`, default `~/.local/state/agent-manager/cloud-budget`. Tests: `src/gateway-budget.test.js` and `scripts/endpoint-budget.test.js`.
