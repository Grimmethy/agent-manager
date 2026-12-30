# Running the feature shepherd

The feature shepherd is a script-only worker in `agent-manager-pipeline-ops`. It does the mechanical feature-manager jobs (clear a dirty checkout, set premium, pin a piece to a lane, retire a superseded hub, recommend a project switch) and makes no model call. Its design is in `docs/shepherd-worker.md` in that repo.

## Status

The index, evidence and decision stages are built and read-only. The executor, the tick and the trigger are later pieces of that repo, so a running shepherd is not yet guaranteed. The marker path and the mode variable below are the contract the dashboard card reads, whatever state the tick is in.

## How to run the shepherd

The shepherd is started by the agent-manager watchdog through a `watchdogScripts` entry in `plugins.json` once its trigger exists. It has no timer of its own: it wakes on a change to the queue state, not on a poll. To run one tick by hand from a checkout of `agent-manager-pipeline-ops`, use the entry script the trigger uses, with the same environment:

```
SHEPHERD_MODE=dry-run node <path to the shepherd entry script>
```

Replace `<path to the shepherd entry script>` with the path inside your own checkout. Do not commit a machine-specific path into this doc.

## The three modes

The mode is set by `SHEPHERD_MODE` and is one of:

- `dry-run` (the default). The shepherd reads the queues, decides, and writes each decision to the ledger with the action it would take. It calls no route and changes no record. Use it for a 15 minute read on the live queues before anything else.
- `on`. The shepherd carries out the decisions that pass validation: it calls the dashboard routes listed in `docs/shepherd-worker.md`. Setting `on` is the owner's step.
- `off`. The shepherd's tick checks the marker first and exits without reading or writing anything. The card's Turn off button sets this state.

In every mode the shepherd never merges, discards, pushes, deletes a branch, restarts the pipeline, switches a project, edits task text, runs `git stash`, or touches a checkout file.

## Configuration variables

Each value is a placeholder. Set the real paths in your own environment or in `~/.config/pipeline-ops/shepherd.env`. The mode is read from that file.

| Variable | Meaning | Default when unset |
|---|---|---|
| `SHEPHERD_MODE` | `dry-run`, `on` or `off` | `dry-run` |
| `SHEPHERD_DISABLED_PATH` | the on/off marker file. Its presence means off. Set it to `<SHEPHERD_DISABLED_PATH>` | `~/.local/state/pipeline-ops/shepherd-disabled` |
| `SHEPHERD_LEDGER_PATH` | the append-only ledger the card reads. Set it to `<SHEPHERD_LEDGER_PATH>` | `~/.local/state/pipeline-ops/shepherd-ledger.jsonl` |

The marker and ledger names follow the worker kit's pattern (`<NAME>_DISABLED_PATH`, `<NAME>_LEDGER_PATH`, with `NAME` in capitals), the same as every other pipeline-ops worker. The dashboard reads the same two variables, so the card and the worker always look at the same files.

## Turn on and Turn off

The card's button sends `POST /api/pipeline-ops-workers/shepherd/enabled` with `{"enabled": false}` or `{"enabled": true}`.

- Turn off writes the marker at `SHEPHERD_DISABLED_PATH`. It is a small JSON file holding `disabledAt`, the UTC time of the switch. The write goes to a temporary file first and is then renamed over the marker, so a reader never sees a half-written file.
- Turn on removes the marker. It is idempotent: turning on a worker that is already on does nothing.

An unknown worker name returns 404 and a body other than `{"enabled": true|false}` returns 400. Neither writes anything.

## Reading the Workers-tab card

The card sits beside the other pipeline-ops worker cards and is filled from `GET /api/pipeline-ops-workers`, which reads the shepherd's ledger and marker. The card shows:

- **Mode**: the mode of the most recent ledger row (`dry-run`, `on` or `off`). A switched-off worker shows its switch state from the marker, not the last mode.
- **Last tick**: the time of the newest ledger row, with its age in seconds.
- **Last outcome**: the outcome of the most recent decision, such as `CLEAR-DIRTY-CHECKOUT`, `SET-PREMIUM`, `PIN-TO-LANE`, `RETIRE-SUPERSEDED`, `RECOMMEND-SWITCH`, `HOLD-FOR-OWNER` or `WAIT`. A `HOLD-FOR-OWNER` row carries the one question the owner must answer.
- **Today**: counts of outcomes today, how many actions ran in `on` mode, and how many failed.
- **Turn on / Turn off**: the button that writes or removes the marker.

A worker with no ledger, no trigger state and no marker has no card. The card does not write anything on read; only the button writes.

## Known limits

- Pinning covers only the next piece of a premium hub. A premium task that is not a hub piece is not pinned.
- A lane counts as free when its heartbeat shows no current task, so a lane between tasks can look free.
- The card has not been checked in a browser at a narrow width; verify it in the dashboard before relying on it.
