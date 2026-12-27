# How the pipeline handles context, and what stops two workers taking one task

This page is for a reader who does not know the code. It says what the code does today. Where something is not built yet, it says so. Each statement names the file it comes from.

## Short answer

A model call has a fixed window of tokens. The pipeline keeps each step inside that window in two ways: it cuts long tool output before it enters the conversation, and it stops a step before the window overflows. A task is claimed by moving its file, so only one worker can hold it.

## Inside one step

Source: `src/local-tool-client.js`

- **Tool output is cut.** A tool result is cut to 8000 characters (`MAX_TOOL_RESULT_CHARS`) before it goes into the conversation history. A cut result ends with a note saying how long the full result was and that only the first part is kept. The note means nothing is dropped without a trace.
- **Tokens are measured from the model.** Before each turn, the pipeline estimates the conversation's token count. The estimate starts from the real prompt-token count the model reported on its last turn, then adds the text added since.
- **A reserve is kept for the answer.** The pipeline keeps 2500 tokens free for the model's reply (`RESERVED_RESPONSE_TOKENS`). If the estimate plus that reserve reaches the pinned context size (`PINNED_NUM_CTX`), the check marks the turn as triggered (`contextWillTrigger`), and the step moves to a forced summary turn instead of another normal turn.
- **The summary turn gets a digest of the tool calls.** The digest is built by `buildToolLogDigest`, which lists the calls made so far, with their text cut to fit.
- **Every check is logged.** Each context check is written by `logContextAudit`.

## Known gap: a step that hits the limit is not resumed

Source: `src/implement-checkpoint.js`

A step that reaches the limit is ended. It is not resumed. The file `src/implement-checkpoint.js` can classify an implement stop (for example as `context-exhaustion`) and save or reload a checkpoint of the work so far. No code calls it yet: nothing in `src/` or `scripts/` imports it. Until it is wired into the step runner, a step that runs out of context ends where it stopped.

## On one machine: how a worker claims a task

Source: `scripts/local-worker.sh`

- A worker claims a task by moving its file out of `pending/` into `drafting/<worker id>/` with `mv -n`. A move never overwrites. Two workers may try at the same time; the one whose move succeeds holds the task, and the worker checks that the move worked before it starts drafting.
- A move is atomic on the same filesystem, so another worker cannot pick up the same file mid-move.
- If a worker cannot start a task for a reason that is not the task's fault (for example, the cloud lane is switched off, or the model host is paused), it moves the file back into `pending/` with a history line. No attempt is counted.

## The dispatch queue

Source: `src/dispatch-claim.js`

- The dispatch queue is one file. Before a worker reads and changes it, the worker creates a lock file, `dispatch-queue.lock`, with an exclusive create. If the lock is already held, the claim throws a busy error. A busy lock is never reported as an empty queue.
- A lock file older than 60 seconds is treated as left behind by a dead process. It is removed once, and the claim is tried again.
- A claim older than 10 minutes whose worker is no longer working on that task is released, so the task can be claimed again (`ORPHAN_CLAIM_GRACE_SECONDS`).

## Across machines: leases

Source: `docs/agents/leases.md`

- One ledger, `leases.json`, on the wok machine records every task lent to a node. A lease says the task belongs to that node until a time.
- A lease lasts one hour by default. `AGENT_MANAGER_LEASE_TTL_MS` changes it.
- A lend is refused while the task already has a live lease. An expired or returned lease can be replaced.
- A node may hold only so many leases at once: its registered concurrency cap, or `AGENT_MANAGER_NODE_MAX_OUTSTANDING` (default 3) if none is registered.
- Known gap: an expired lease is only marked expired and listed. Putting its task back in the pool is done by `settleExpired`, and nothing calls it yet. The owner can list expired leases with `node src/lease-ledger.js expire`.

## Where to read the code

- `src/local-draft.js`: the draft run that goes through the plan, implement and critique steps and files the result for review.
- `src/local-tool-client.js`: the tool loop, the result cut, and the context check.
- `src/implement-checkpoint.js`: the checkpoint store, not yet wired in.
- `scripts/local-worker.sh`: the claim by move, and the moves back to `pending/`.
- `src/dispatch-claim.js`: the dispatch queue and its lock file.
- `docs/agents/leases.md`: leases across machines.
