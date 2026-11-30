# Lease System Baseline (HUB0996 · 1/2)

This document captures the current state of the lease system before implementing heartbeat and kind-based TTL (HUB0996 · 2/2).

## Confirmed: TTL Logic (src/lease-ledger.js:15-19)

```javascript
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 3,600,000ms / 1 hour

function defaultTtlMs(env = process.env) {
  const n = Number(env.AGENT_MANAGER_LEASE_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_MS;
}
```

**Current behavior:** Flat two-tier override — `AGENT_MANAGER_LEASE_TTL_MS` (valid positive number) > `DEFAULT_TTL_MS`. No `kind` parameter exists.

## Confirmed: expireLeases Has No Callback (src/lease-ledger.js:77-85)

```javascript
function expireLeases({ now = Date.now(), env = process.env } = {}) {
  const leases = load(env);
  const expired = [];
  for (const lease of Object.values(leases)) {
    if (lease && lease.state === 'lent' && !(Date.parse(lease.expiresAt) > now)) {
      lease.state = 'expired';
      expired.push(lease);
    }
  }
  if (expired.length) save(leases, env);
  return expired;
}
```

**Current behavior:** Pure state-transition — marks rows `expired`, returns the array. No callback mechanism.

## Confirmed: Lease Creation Patterns (src/lend-task.js)

- `lendTask()` calls `lendLease()` and handles failure with `cancelLease()`
- `reclaimExpired()` calls `expireLeases()` and loops over expired leases to clear `leasedTo`
- No post-expiry callback invoked by `expireLeases`

## Confirmed: Registry Structure (src/node-registry.js)

- Export surface: `publishedSha`, `behindTooLong`, `markBehindNotified`, `nodesDir`, `staleMinutes`, `isValidNodeId`, `loadNodes`, `loadTokens`, `registerNode`, `verifyToken`, `recordHeartbeat`, `statusOf`, `listNodes`, `sweepStale`, `main`
- No existing TTL or lease-related logic beyond `nodesDir` (used by lease-ledger)

## Confirmed: Test Conventions (src/lease-ledger.test.js)

**Mocking strategy:**
- `Date.now` mocked via `now` parameter
- `process.env` mocked via `env` parameter (uses `AGENT_MANAGER_NODES_DIR` to isolate temp dirs)
- `fs` not mocked — real filesystem operations in temp dirs via `fs.mkdtempSync`

**Assertion style:**
- `node:test` + `node:assert/strict`
- `assert.deepEqual` for object comparison
- `assert.equal` for scalar comparison
- `assert.match` for regex matching
- `assert.ok` for truthiness checks

**Test structure patterns:**
- Flat `test()` calls (no `describe` nesting)
- Each test is self-contained with its own `tmp()` setup
- Helper function `tmp()` creates isolated temp directory and env
- CLI tested via `spawnSync` for real process execution

## Confirmed: Heartbeat Files Absence

- `src/lease-heartbeat.js` does not exist
- `src/lease-heartbeat.test.js` does not exist

## Next Subtask (HUB0996 · 2/2) Will Need To:

1. Add `kind` parameter to `defaultTtlMs` with precedence: env override > `'premium'` kind (1200000ms) > default (3600000ms)
2. Add `clearLeasedTo` callback to `expireLeases` (invoked per expired row)
3. Create `src/lease-heartbeat.js` with `heartbeat(row, now, ttlMs)` function
4. Create `src/lease-heartbeat.test.js` with tests mirroring lease-ledger.test.js conventions
