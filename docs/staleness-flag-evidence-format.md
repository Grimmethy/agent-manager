# Staleness Flag Evidence Line Format

> Contract between `src/staleness-audit-signals.js` (writer) and `src/adhoc-staleness-flag.js` (reader).

## Overview

When the staleness audit classifies a task as **already-implemented**, it attaches one or more **evidence lines** — plain English strings that explain *why* the work appears already done. The action module reads these lines to stamp a `stalenessFlag` on the task and to populate the human-facing audit trail.

## Writer: `src/staleness-audit-signals.js`

The writer is the function `alreadyImplementedSignal(repoRoot, task, existsAtRef)`. It returns:

```js
{
  strong: boolean,          // true when at least one evidence line was produced
  strongEvidence: string[], // the evidence lines (see format below)
  phraseHits: string[],     // secondary evidence: grep hits for task-phrases in named files
}
```

### Evidence line format

Every item in `strongEvidence` follows one of two templates. The back-ticked token is the **symbol** the task asked to create or add; the right-hand side is the **proof of existence**.

| Case | Template |
|------|----------|
| Symbol contains `.` or `/` (a file path) and exists in the working tree | ``asks to create `\`<sym>\` -- but <repo-relative-path> already exists`` |
| Symbol contains `.` or `/` (a file path) and exists only on the task's chain branch | ``asks to create `\`<sym>\` -- but it already exists on this task's branch`` |
| Symbol is an identifier (function / class / module-level const) | ``asks to add `\`<sym>\` -- but it is already defined in <file-path>`` |

### Examples of valid evidence lines

```
asks to create `compactLedger.js` -- but src/services/compactLedger.js already exists
asks to create `tileGrid.ts` -- but it already exists on this task's branch
asks to add `xpFor` -- but it is already defined in src/models/payment.js
asks to add `processCallLog` -- but it is already defined in src/services/callLog.js
```

### When no evidence line is produced

`alreadyImplementedSignal` returns `{ strong: false, strongEvidence: [], phraseHits: [] }` in these cases:

- `repoRoot` is falsy.
- The task is a **repair task** (title starts with `Repair agent/` or the promptContext rawText begins with `REPAIR TASK for the existing branch`). Repair tasks name things the branch already added — that's the reason for the repair, not a sign the work is done.
- No symbols extracted from the task text match existing definitions or files.

## Reader: `src/adhoc-staleness-flag.js`

The reader is the function `classifyStaleTask(candidate)`. It receives a candidate object produced by `findStalenessCandidates` in `src/staleness-audit.js`:

```js
{
  task: object,
  reasons: string[],        // e.g. ['already-implemented-strong']
  evidence: string[],       // forwarded from the audit signal's strongEvidence
  duplicateOf: object|null,
  touchedFiles: string[],
}
```

### Classification rule for `already-implemented`

When `reasons` contains `'already-implemented-strong'`, the classifier returns:

```js
{
  reason: 'already-implemented',
  disposition: 'retire',
  confidence: 'high',
  evidence: [...originalEvidence],
  confidenceSource: 'deterministic-rule',
}
```

All other signals (`invalid-premise`, `duplicate-of`, `decompose-loop`, `fabrication-repeat`, `retries-exhausted`) use disposition `'review'` or `'re-scope'` and confidence `'medium'` — they do **not** trigger automatic closure.

### Confidence threshold

Only `already-implemented` with confidence `>= 0.8` (i.e. confidence `'high'` = 0.95) reaches the closure step. Medium-confidence duplicates and all other signals return `{ shouldClose: false }`.

## Closure record (what lands on the task)

When the flag is stamped, the task JSON gains a `stalenessFlag` object:

```json
{
  "stalenessFlag": {
    "reason": "already-implemented",
    "disposition": "retire",
    "confidence": "high",
    "confidenceSource": "deterministic-rule",
    "evidence": [
      "asks to add `xpFor` -- but it is already defined in src/models/payment.js"
    ],
    "flaggedAt": "2026-11-30T12:00:00.000Z",
    "votedAt": null,
    "voteResult": null
  }
}
```

### Field meanings

| Field | Type | Description |
|-------|------|-------------|
| `reason` | string | Classification key: `'already-implemented'`, `'invalid-premise'`, `'duplicate-of'`, `'decompose-loop'`, `'fabrication-repeat'`, `'retries-exhausted'` |
| `disposition` | string | `'retire'` (archive), `'review'` (human inspects), or `'re-scope'` (re-file) |
| `confidence` | string | `'high'`, `'medium'`, or `'low'` |
| `confidenceSource` | string | `'deterministic-rule'` (signal confidence >= 0.8), `'heuristic-default'`, or the name of a model that produced the result |
| `evidence` | string[] | The full array of evidence lines from the audit signal |
| `flaggedAt` | ISO timestamp | When the flag was written |
| `votedAt` | ISO timestamp \| null | When a CONFIRM/DENY vote resolved a medium-confidence flag (null if no vote) |
| `voteResult` | string \| null | `'confirmed'` or `'denied'` from the vote (null if no vote) |

### History event

A history event of type `'advisory'` is also appended:

```
staleness flag: already-implemented (high, retire) -- asks to add `xpFor` -- but it is already defined in src/models/payment.js
```

The string after the `--` is `evidence[0]` (the first evidence line) truncated to 400 characters.

## Idempotency and cooldowns

- A task that already carries a fresh flag for the **same reason** (within `FLAG_TTL_MS` = 3 days) is skipped.
- A `stalenessKeep` cooldown (set by the "Keep" button, `KEEP_COOLDOWN_MS` = 21 days) suppresses re-flagging.
- The environment variable `AGENT_MANAGER_ADHOC_STALENESS_FLAG` must be truthy; the sweep is disabled when set to `false`.

## Decision table

| Signal | Confidence | Disposition | Triggers closure? |
|--------|-----------|-------------|-------------------|
| `already-implemented` (strong evidence) | high | retire | Yes (human archives) |
| `invalid-premise` | high | retire → review if feature-guarded | No (human inspects) |
| `duplicate-of` (hub-capped, done) | high | retire | No |
| `duplicate-of` (different titles) | medium | review | No |
| `duplicate-of` (generic overlap) | medium | retire | No |
| `decompose-loop` | medium | re-scope | No |
| `fabrication-repeat` | medium | capability-ceiling | No |
| `retries-exhausted` | medium | capability-ceiling | No |
