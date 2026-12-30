# Multi-node Agent Manager: how the pieces fit

Wok (the machine that owns the ledger, review, verification and merge) can lend tasks to other machines on the same LAN, for example grimm. A node drafts a task and sends the **drafted record** back; wok reviews and merges it through its own pipeline (owner decision 2026-11-11, "record as the package"). This page is the map; each part has its own page with the details. **Nothing here starts by itself**: the owner registers a node, creates its token files, starts the servers, and merges through the normal flow.

## The parts

| Part | File | Runs on | Details |
|---|---|---|---|
| Node registry and heartbeat intake | `src/node-registry.js`, `src/node-registry-server.js` | wok | `nodes.md` |
| Heartbeat client | `src/node-heartbeat.js` | every machine | `nodes.md` |
| Pause switches (node and global) | `src/worker-switch.js` | every machine | "Pausing a machine" in `lanes.md` |
| Site-traffic auto-pause | `src/site-traffic-monitor.js` | grimm | `site-traffic-monitor.md` |
| Lease ledger | `src/lease-ledger.js` | wok | `leases.md` |
| Node affinity | `src/node-affinity.js`, one line in `src/next-claimable-task.js` | every machine | this page |
| Node intake (`POST /lend`) | `src/node-intake-server.js` | the node | `nodes.md`, "Lending a task to a node" |
| Record package (version 2) | `src/review-package.js` (`buildRecordPackage`) | the node builds it, wok ingests it | this page |
| Node outbox stop | `src/node-outbox.js`, `scripts/local-worker.sh` | the node | this page |
| Send command | `src/node-package-send.js` | the node | this page |
| Node provisioning | `scripts/provision-node.sh` | the node | `multi-node-runbook.md` |
| Repo bundle export and import | `scripts/export-repo-bundle.sh`, `scripts/import-repo-bundle.sh` | wok exports, the node imports | `multi-node-runbook.md`, section 2a |
| Gateway unit for a node | `scripts/provision-node-gateway.sh` | the node | `multi-node-runbook.md`, section 2a; `cloud-lane.md` |
| Package intake (`POST /package`) | `src/package-intake-server.js` | wok | this page |
| Branch package (version 1) | `src/review-package.js` (`buildPackage`) | the node builds it | this page; not used for node work |
| Branch relay | `src/branch-relay.js` | wok | `branch-relay.md`; not used for node work |
| Notifier | `src/notify.js` | every machine | `notifier.md` |

## Pull model (default)

The pull model is the default path for node work. A node **pulls** its own tasks: a worker on the node asks wok for the next piece of work, wok stamps a one-hour lease on it, and the node owns the whole pipeline from draft through merge. The lend-and-package path below is kept only until the trial of the grimm-as-a-node entry passes.

1. **Claim.** The node's pull daemon sends `POST /claim` (body `{id, classes?}`) to wok's registry server (`src/node-registry-server.js`). Wok first runs `settleExpired()` lazily on any lease that has passed its `expiresAt`, then picks the next task the node is allowed to claim (no `leasedTo`, or `leasedTo` equal to the node's id, and not already claimed elsewhere). Wok stamps a lease row in `leases.json` (`lendLease`) with a one-hour TTL and returns `{task, lease, repo}`. The claim is a one-hour lease; two machines never get the same task because a live lease beats any later claim.
2. **Expiry check (merged or in-progress).** When the hour is up, wok asks the node (`POST /status` on the node's intake, or the injected `askNode` callback) whether the task is **merged**, **in-progress**, or **unknown**. Merged closes the lease; in-progress renews it for another TTL; unknown returns the task to the pool (the lease becomes `expired`, the record's `leasedTo` is cleared by `reclaimExpired`). Settlement is lazy: it runs on the next claim request, with no timer.
3. **Events.** The node posts one event per pipeline stage (`POST /event` on the registry server): `drafted`, `reviewed`, `applied`, `merged`, `blocked`, `failed`. Wok records it on the lease row (`lastEvent`, `lastEventAt`); `merged` closes the lease. The heartbeat is presence only.
4. **Hub stickiness.** Hubs are sticky: the node that holds the first claim on a task keeps getting later pieces addressed to that hub. This is enforced by the lease row's `nodeId` and the node affinity check in `next-claimable-task.js`.
5. **Pull daemon.** A small loop on the node that calls `POST /claim` whenever a worker is idle (triggered by the worker becoming free, not by a timer). When wok is unreachable the daemon stops pulling; running stages finish; events and merge notices queue in the outbox.
6. **Repo on demand.** The node clones a task's repo on first use and `git fetch`es at every claim (GitHub is the shared truth). The clone directory is `AGENT_MANAGER_NODE_REPOS_DIR` (default `$HOME/.local/state/agent-manager/repos`).
7. **Low priority units.** Node workers run at nice 19 and idle IO class. Caps stay at concurrency 3, load 3.0 and free RAM 3 GB until a stress test raises them. A site visitor stops new claims and new stages at once; a running stage finishes; resume after 5 idle minutes.

## How a task travels (the default: the record is the package)

The stock pipeline makes a branch only when `scripts/apply-task.sh` applies an approved record's `rawDiff`, so a node does not build a branch: it stops after the draft and ships the drafted record, which already carries the diff.

1. **Lend.** As below: wok records a lease, posts the task to the node's intake and stamps `leasedTo` on its own record, which stays in `queue/pending` or `queue/adhoc`.
2. **Claim and draft.** A worker whose `AGENT_MANAGER_NODE_ID` is the node claims only work leased to it and runs the ordinary plan, implement and critique stages.
3. **Stop at the outbox.** In `scripts/local-worker.sh` a successful draft on a node worker (`node src/node-outbox.js is-node` exits 0: the id is set and is not `wok`) is filed in `queue/node-outbox/` instead of `queue/review/`. A blocked, needs-clarification, recorded or failed draft goes where it always went. Nothing reviews or applies on the node.
4. **Send.** `node src/node-package-send.js --url <wok package intake url> --token-file <file> --node-id <id> --outbox <queue/node-outbox dir>` sends each record (sorted by name) as a version 2 package `{version: 2, kind: 'record', taskId, nodeId, record, builtAt}`; `buildRecordPackage` drops votes, history, `leasedTo` and any key that looks like a token, secret or password. A 2xx answer moves the record to `queue/node-sent/`; anything else leaves it in the outbox. It prints `{sent, failed, remaining}` and exits 0, or 3 when any failed, or 2 for a missing argument, an unreadable or empty token file or an outbox that is not a directory.
5. **Receive.** `POST /package` checks the node's token and registered address, validates the package (version 2 needs `kind` `record` and a non-empty `record.rawDiff`; there is no branch or sha), and requires a lease for that task on that node. It also requires the leased original in `queue/pending` or `queue/adhoc` (409, nothing stored, lease kept, when it is gone). It stores the package in `queue/node-packages/<taskId>.json`, writes the node's record to wok's `queue/review/` under the original's file name (`leasedTo` removed, `fromNode` set, `status` `needs-review`, a `node-draft-received` history entry), deletes the original, ends the lease with `returnLease` and sends one summary notice.
6. **Review and merge.** From `queue/review/` wok's ordinary ornith review, apply, verifier and merge run unchanged; no new merge rule and no branch relay.
7. **Expiry.** `expireLeases()` marks leases past their time `expired`; the caller puts those tasks back in the pool.

## The branch path (version 1; not used for node work)

The version 1 branch package and the relay stay in the code and keep working, but nothing in the node setup uses them. For reference:

1. **Lend.** Wok records a lease (`src/lease-ledger.js`, `lendLease(taskId, nodeId)`, default 1 hour) and posts `{task, lease}` to the node's intake `POST /lend`. The node writes the record, stamped `leasedTo: <node id>`, into its own `queue/adhoc/`.
2. **Claim.** A worker claims only work for its own node: `claimableOnNode(task, nodeId)` in `src/node-affinity.js`. A worker's node is its `AGENT_MANAGER_NODE_ID`; with none set it is the ledger owner, `wok`. A task with no `leasedTo` is claimed only on wok, and a task leased to a node is never claimed anywhere else (a lease also beats an operator pin).
3. **Build.** The node runs the ordinary pipeline on the task and pushes nothing to GitHub (this path needs a node pipeline that builds a branch).
4. **Package.** `buildPackage({record, nodeId, branch, sha})` in `src/review-package.js` makes `{version: 1, taskId, nodeId, branch, sha, record, builtAt}`; the record loses `localVotes`, `history` and any key that looks like a token, secret or password. `sendPackage(pkg, {url, tokenFile})` POSTs it with the node's token to wok's package intake.
5. **Receive.** `POST /package` on `src/package-intake-server.js` checks the node's token (`verifyToken` of `src/node-registry.js`) and registered address, validates the package, requires a lease for that task on that node (409 otherwise), stores it atomically in `queue/node-packages/<taskId>.json`, ends the lease with `returnLease`, and sends one summary notice (key `node-package:<taskId>`).
6. **Relay.** `relayBranch({branch, sha, nodeUrl, repoRoot})` fetches the node's `agent/` branch over the LAN and pushes it to origin, only when its head is exactly the package's sha. From there the dashboard, verifier and merge route work as always.
7. **Expiry.** As above.

**Legacy status.** The lend-and-package path (this section) is **legacy**: it stays in the code and keeps working, but it is only the bootstrap for the pull model. It is used until the trial of the grimm-as-a-node entry passes; once the trial passes the pull model takes over entirely and this path is retired.

## Settings (all environment variables)

| Variable | Used by | Default |
|---|---|---|
| `AGENT_MANAGER_NODES_DIR` | registry, tokens, `leases.json` | `$HOME/.local/state/agent-manager/nodes` |
| `AGENT_MANAGER_NODES_BIND`, `AGENT_MANAGER_NODES_PORT` | heartbeat intake | `127.0.0.1`, 7471 |
| `AGENT_MANAGER_LEASE_TTL_MS` | lease ledger | 1 hour |
| `AGENT_MANAGER_NODE_ID` | node affinity, heartbeat client | unset = `wok` |
| `AGENT_MANAGER_LENDER_TOKEN_FILE`, `AGENT_MANAGER_LENDER_ADDRESS` | node intake | file required (exit 2 without it); address unset = any |
| `AGENT_MANAGER_INTAKE_BIND`, `AGENT_MANAGER_INTAKE_PORT` | node intake | `127.0.0.1`, 7472 |
| `AGENT_MANAGER_PACKAGE_BIND`, `AGENT_MANAGER_PACKAGE_PORT` | package intake | `127.0.0.1`, 7473 |
| `AGENT_MANAGER_PIPELINE_DIR` | node intake (where `queue/adhoc/` is), package intake (where `queue/node-packages/` is) | required |
| `AGENT_MANAGER_CLAIM_URL` | pull daemon (`POST /claim`) | required (wok's registry URL) |
| `AGENT_MANAGER_NODE_TOKEN_FILE` | node auth (heartbeat, claim, event) | file required (exit 2 without it) |
| `AGENT_MANAGER_NODE_REPOS_DIR` | repo on demand (clone + fetch target) | `$HOME/.local/state/agent-manager/repos` |
| `AGENT_MANAGER_NODE_REVIEWS` | node review run (`src/node-review-run.js`) | unset = `off`; `shadow` and `on` review the draft on the node; any other value sends the draft unreviewed |

Tokens are read from files, never from the environment, never printed and never in a repository. Every server binds loopback until the owner sets its `..._BIND` to the machine's LAN address.

## Lend one task to grimm by hand

1. On wok: `node src/node-registry.js register grimm --address <grimm LAN address> --cores 4 --ram-gb 15 --gpu "RX 580" --providers claude-haiku,claude-sonnet --cap 3`. Copy the printed token to grimm into a file only its user can read.
2. On grimm: run `scripts/provision-node.sh grimm <pipeline-dir> <node-repo-dir>` (see `multi-node-runbook.md`), create the lender token file (`chmod 600`) and start `node src/node-intake-server.js` with `AGENT_MANAGER_LENDER_TOKEN_FILE`, `AGENT_MANAGER_LENDER_ADDRESS` (wok's address), `AGENT_MANAGER_PIPELINE_DIR`, `AGENT_MANAGER_INTAKE_BIND`. Start grimm's workers with `AGENT_MANAGER_NODE_ID=grimm`.
3. On wok: start `node src/package-intake-server.js` with `AGENT_MANAGER_PIPELINE_DIR` and `AGENT_MANAGER_PACKAGE_BIND`.
4. On wok: `node src/lend-task.js lend <taskId> grimm --url <grimm intake /lend url> --token-file <lender token file>` (with `AGENT_MANAGER_PIPELINE_DIR` set; it takes the lease, posts `{task, lease}` and stamps `leasedTo`).
5. When the node has drafted it, run `node src/node-package-send.js` on the node (see "How a task travels"); on wok `node src/lease-ledger.js list` then shows `returned`.
6. The record is now in wok's `queue/review/`: review and merge happen as for any task.

## Node review (shadow)

A node can review its own draft and send that review with the package. It is shadow only: a node's review decides nothing, and every draft still gets the primary's own review.

- `reviewCapable` in the node's registry entry: absent or `'false'` ignores a node review; `'shadow'` and `'true'` only compare it with the primary's verdict.
- The package field `nodeReview` is `{taskId, diffSha, claims, derivedFacts: {}}`. `diffSha` is the sha256 of the record's `rawDiff`. `claims` holds `verdict` (`approved` or `rejected`, required), and may also hold `votes`, `reasons`, `model`, `codeSha`, `baseSha` and `verification`. Without a valid `claims.verdict` the node review is not stored and the draft is still accepted.
- Files live under `node-reviews/` in the pipeline folder: `<taskId>.<diffSha>.json` holds a node review, and `ledger.jsonl` gets one line per task and diff once the primary has reached its verdict (`needs-work` and `blocked` count as `rejected`).
- Report the agreement: `node src/node-review-ledger.js <pipeline folder>/node-reviews/ledger.jsonl`.
- Routing on a node's verdict is not built, and nothing sends `nodeReview` yet.
- A review that cannot run (no checkout, base commit missing, gateway at its plan limit, a failed review) or a switch that is not `shadow` or `on` sends the draft to the primary's review unchanged, without `nodeReview`; the node's lane log names the task and the reason.

## What is not automatic

Nothing copies a repo or the gateway to a node, confirms the gateway's use of the Claude login, or starts it (the scripts of section 2a of the runbook only read or write files). Nothing lends a task, starts a server, registers a node, runs the heartbeat timer, sends a node's outbox, relays a branch or deploys to grimm by itself. Merging stays the normal verified flow, and deploys stay manual.
