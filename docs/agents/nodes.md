# Node registry

The machines that make up this Agent Manager (wok, grimm, any machine added later) are listed in a small registry on wok. A machine joins by being registered; it stays visible by sending a heartbeat; a machine that goes quiet raises one urgent notification. This page is the contract the later pieces of the multi-node plan (the heartbeat client, the ledger and leases) rely on.

## Files

Both live in `AGENT_MANAGER_NODES_DIR` (default `$HOME/.local/state/agent-manager/nodes`), outside any repository.

- `nodes.json`: a map `id -> record` `{id, address, cores, ramGb, gpu, allowedProviders, concurrencyCap, pauseRules, lastSeen, lastAddress, state, load, freeRamGb, paused}`, written atomically.
- `nodes-tokens.json`: a map `id -> token`, mode 600. A token is made when a node is registered and printed once. It is never in a node record and never in the dashboard list.

A node id is lowercase letters, digits and dashes, at most 31 characters, not starting with a dash.

## Registering a node

`node src/node-registry.js register grimm --address 192.0.2.40 --cores 4 --ram-gb 15 --gpu "RX 580" --providers claude-haiku,claude-sonnet --cap 3`

It prints `{record, token}` as JSON. Copy the token to the node into a file only that machine's user can read (the heartbeat client reads it from a file, never from the environment or a repository). Running the command again for an existing node updates its details and keeps the token (`token` prints as `null`); add `--rotate` to make a new one. `node src/node-registry.js list` prints every node with its computed status.

## Heartbeat

The heartbeat is received by its own small server, `node src/node-registry-server.js`, **not** by a dashboard route. The dashboard binds loopback by default and, when opened to the LAN, protects every write endpoint with one shared secret; a heartbeat client holding that secret could merge branches. The intake accepts only a heartbeat and checks a per-node token.

- Settings: `AGENT_MANAGER_NODES_BIND` (default `127.0.0.1`; set it to wok's LAN address to accept other machines) and `AGENT_MANAGER_NODES_PORT` (default `7471`). `AGENT_MANAGER_NODES_REGISTRY_URL` is new: it is the registry address (the heartbeat URL on wok, for example `http://<wok LAN address>:7471/heartbeat`) that the intake reports to, read from the node's unit environment. Intake does not read it yet; the wiring step that uses it lands later in this chain.
- `POST /heartbeat` with `Authorization: Bearer <that node's token>` and JSON `{id, address?, state, load, freeRamGb, paused, at}` (`state` is `up` or `off`; `paused` is a boolean). Reply `200 {ok: true, globalPause, serverTime}`.
- `globalPause` is true while a global pause marker (`src/worker-switch.js` `_pause-global`, see "Pausing a machine" in `lanes.md`) is active on wok and was not itself set from wok's heartbeat reply, so a node that applied the pause cannot echo it back.
- Errors: 400 for a body that is not a JSON object, is over 8 KB, or has an unusable field; 401 for a missing or wrong token (the same answer for an unknown node, so ids cannot be probed); 403 when the request does not come from the address the node was registered with (a node registered without an address is accepted from anywhere that holds its token); 404 for any other path; 405 for any other method on `/heartbeat`.

## Status and the stale alert

Status is computed, never stored: `stale` (no heartbeat for `AGENT_MANAGER_NODE_STALE_MIN` minutes, default 5, or never one), `off` (the node reported state `off`), `paused` (it reported its machine pause is active), otherwise `up`.

After every heartbeat the intake calls `sweepStale`, so a heartbeat from any node (wok heartbeats too) checks all the others: an event, not a polling loop. For each node that has been seen before and is stale (not `off`) it sends one urgent notification through `src/notify.js` with the key `stale-node:<id>`; the notifier de-duplicates by key, so a long outage is one message per notifier window, not one per heartbeat. A node that never sent a heartbeat and a node that is off raise nothing.

## Dashboard

`GET /api/nodes` (read-only) returns the list with each node's status, for the Workers tab and status pages.

## Heartbeat client

`node src/node-heartbeat.js` runs on every machine, wok included. One run builds the payload `{id, state: "up", load, freeRamGb, paused, at}` (free RAM is `MemAvailable` from `/proc/meminfo`, which counts reclaimable cache, falling back to `os.freemem()`), POSTs it to the intake and prints one JSON line.

Settings (environment): `AGENT_MANAGER_NODE_ID`, `AGENT_MANAGER_NODE_URL` (the **intake** URL, for example `http://192.0.2.30:7471/heartbeat`, not the dashboard), `AGENT_MANAGER_NODE_TOKEN_FILE` (a file holding the node's token; the token is never read from the environment, never printed or logged, never in a repository), optional `AGENT_MANAGER_NODE_ADDRESS` and `AGENT_MANAGER_NODE_TIMEOUT_MS` (default 5000). Missing settings or an unreadable or empty token file exit 2 so a timer shows the unit as failed.

The reply's `globalPause` is applied to this machine's markers: true sets a global pause with source `wok` and a 3 minute expiry that every heartbeat refreshes, so it ends by itself if wok stops answering; false clears the global pause only when its source is `wok`. A global pause set here by anyone else is never overwritten or cleared, and the node pause is never touched. A POST that cannot be made, a non-2xx answer or a reply that is not JSON changes nothing and still exits 0.

Setting up a machine (the owner's steps, nothing here is automatic): register it on wok (`node src/node-registry.js register grimm --address <its LAN address> ...`), copy the printed token into a file on that machine that only its user can read (`chmod 600`), and run the heartbeat every minute with a systemd user timer (example, not enabled):

```ini
# ~/.config/systemd/user/am-node-heartbeat.service
[Unit]
Description=Agent Manager node heartbeat
[Service]
Type=oneshot
Environment=AGENT_MANAGER_NODE_ID=grimm
Environment=AGENT_MANAGER_NODE_URL=http://192.0.2.30:7471/heartbeat
Environment=AGENT_MANAGER_NODE_TOKEN_FILE=%h/.config/agent-manager/node-token
ExecStart=/usr/bin/node /path/to/agent-manager/src/node-heartbeat.js

# ~/.config/systemd/user/am-node-heartbeat.timer
[Unit]
Description=Agent Manager node heartbeat, every minute
[Timer]
OnBootSec=30
OnUnitActiveSec=60
[Install]
WantedBy=timers.target
```

Enable with `systemctl --user enable --now am-node-heartbeat.timer`.

## Running the intake (example, not installed)

```ini
# ~/.config/systemd/user/am-node-intake.service
[Unit]
Description=Agent Manager node registry intake
[Service]
Environment=AGENT_MANAGER_NODES_BIND=192.0.2.30
Environment=AGENT_MANAGER_NODES_REGISTRY_URL=http://<wok LAN address>:7471/heartbeat
Environment=AGENT_MANAGER_PIPELINE_DIR=/media/model-cache/github/agent-manager
Environment=AGENT_MANAGER_NOTIFY_URL=http://<wok tailnet address>:<port>/agentmanager
ExecStart=/usr/bin/node /media/model-cache/github/agent-manager/src/node-registry-server.js
Restart=on-failure
[Install]
WantedBy=default.target
```

Not enabled by any code. Opening the intake to the LAN, registering grimm and starting the heartbeat client are separate owner-approved steps.

## Lending a task to a node

Wok lends a task by posting its record to the node's own intake, `node src/node-intake-server.js`. It is a separate small server, **not** a dashboard route, so the lending secret can do one thing: put a task record in that machine's `queue/adhoc/`.

- `POST /lend` with `Authorization: Bearer <lender token>` and JSON `{task: <record>, lease: {taskId, nodeId, expiresAt}}`. Reply `200 {ok: true, taskId}`. The record is written, stamped `leasedTo: <lease.nodeId>`, atomically into `<AGENT_MANAGER_PIPELINE_DIR>/queue/adhoc/<id>.json`; an existing file is never overwritten.
- Errors: 400 for a body that is not JSON, is over 1 MB, lacks a task or lease object, has a task id that is not `[A-Za-z0-9._-]` of 1 to 200 characters, or a lease whose `taskId` is not the task's or whose `nodeId` is empty; 401 for a missing or wrong token; 403 when `AGENT_MANAGER_LENDER_ADDRESS` is set and the request comes from another address; 404 for any other path; 405 for any other method on `/lend`; 409 when that task id is already queued.
- Settings: `AGENT_MANAGER_LENDER_TOKEN_FILE` (a file, mode 600, holding the lender token; never read from the environment; a missing or empty file makes the server exit 2), `AGENT_MANAGER_LENDER_ADDRESS` (the one address allowed to lend; unset means any address that holds the token), `AGENT_MANAGER_PIPELINE_DIR`, `AGENT_MANAGER_INTAKE_BIND` (default `127.0.0.1`) and `AGENT_MANAGER_INTAKE_PORT` (default 7472).

Nothing starts this server by itself: the owner creates the token file on the node, sets the bind address to the node's LAN address and starts it. A worker on that node claims the lent task only because of `leasedTo` (see `src/node-affinity.js`).

## Node unit templates

The node's systemd units live in the repo under `systemd/user/` as templates with placeholders. Each node has its own values file (JSON) with `NODE_NAME`, `CODE_URL`, `REPO_DIR`, and `ENV_FILE`. The `MANIFEST` file maps each template to its installation destination under `~/.config/systemd/user/`.

### Placeholder values

- `{{NODE_NAME}}` -- the node's id (e.g. `grimm`)
- `{{CODE_URL}}` -- the code URL or bind address
- `{{REPO_DIR}}` -- the absolute path to the agent-manager clone
- `{{ENV_FILE}}` -- the path to the node's environment file (e.g. `%h/.config/agent-manager/node-pull.env`)

### Commands

**Diff** -- show what would change without writing:

```bash
node src/node-units.js diff --values <values-file.json> --dest ~/.config/systemd/user
```

**Install** -- render templates and write them, backing up the values file first:

```bash
node src/node-units.js install --values <values-file.json> --dest ~/.config/systemd/user --yes
```

The install command writes `<values-file.json>.prev` before overwriting the values file, so a bad install can be rolled back by restoring the backup.

### Testing

A test verifies every template file is listed in `MANIFEST` and every `MANIFEST` entry exists:

```bash
node --test test/node-units-templates.test.js
```

### Environment variables

The update system uses these environment variables:

- `AGENT_MANAGER_CODE_PULL` -- `on` or `dry-run` to enable code restart
- `AGENT_MANAGER_CODE_URL` -- the code URL for the node
- `AGENT_MANAGER_CODE_RESTART_UNITS` -- comma-separated list of units to restart (unset means default `am-node-pull.service`)

## Bringing up the pull daemon on a node that has no GitHub access

A node without GitHub access gets its clone from wok as a git bundle, and then pulls claimed tasks from wok's claim endpoint with `node src/node-pull.js --daemon` (`src/node-pull.js`, entry wiring in `src/node-pull-entry.js`).

### 1. Sync the clone by bundle

On wok, bundle one branch (`refs/heads/<branch>`, default `master`):

    scripts/export-repo-bundle.sh <repo-dir> <out-dir> [branch]

If the live checkout carries local-only commits, export from a scratch clone whose `master` is `origin/master`.

Copy the bundle to the node, then on the node import it with an absolute bundle path (the convention; `scripts/import-repo-bundle.sh` resolves the path itself):

    scripts/import-repo-bundle.sh <ABSOLUTE bundle path> <clone-dir> [branch]

A fresh clone import removes its `origin`. If the node's clone has a local bare `origin` (grimm: `/workspace/GitHub/agent-manager-origin.git`), the drafting worktrees are built from that bare origin, so after every import run a plain fast-forward push (never force):

    git -C <clone-dir> push origin master

Without that push the drafting sandbox sees the old `master` and a draft fails with `Could not find .../src/<file>` (seen 2026-11-15).

### 2. Environment files

An operator-written file such as `~/.config/agent-manager/node-pull.env` (mode 600; no code reads this name, it is only a convention) holds:

- `AGENT_MANAGER_CLAIM_URL`: `http://<wok LAN address>:7471/claim`
- `AGENT_MANAGER_NODE_TOKEN_FILE`: the registry token file, the same token the heartbeat uses
- `AGENT_MANAGER_NODE_REPOS_DIR`: where `src/node-repo-ensure.js` places the node's repos

The pipeline's `node.env` supplies `AGENT_MANAGER_NODE_ID` and `AGENT_MANAGER_PIPELINE_DIR`. Both files are loaded with `EnvironmentFile=` in the unit.

### 3. systemd user unit

    # ~/.config/systemd/user/am-node-pull.service
    [Service]
    WorkingDirectory=<clone-dir>
    EnvironmentFile=%h/.config/agent-manager/node-pull.env
    EnvironmentFile=<pipeline node.env>
    ExecStart=<absolute path to node> src/node-pull.js --daemon

Do not enable it before wok's registry service has `AGENT_MANAGER_NODE_PIPELINE_DIRS` (the pipelines a node may claim from) and `AGENT_MANAGER_LENDER_TOKEN_FILE` (so expiry settles by asking the node; read in `src/node-status-client.js`).

### 4. Foreground smoke test

    set -a; . ~/.config/agent-manager/node-pull.env; . <pipeline node.env>; set +a
    timeout 10 node src/node-pull.js --daemon

A claim with nothing to hand out is answered idle (`handleClaim` in `src/node-registry-server.js` returns `task: null, retryAfterSec`).
A claim that names a task (`task` in the body, sent by `src/node-pull.js --task`) is handed that task, or `task: null` with `reason: 'named-task-not-lendable'` when that task cannot be lent, and it never leases a different task.

### 5. Pausing claims

Creating the file `node-pull-paused` in `AGENT_MANAGER_STATE_DIR` (default `~/.local/state/agent-manager`) stops claiming (`isPaused` in `src/node-pull-entry.js`).
