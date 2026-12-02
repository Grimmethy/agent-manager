---
source: brain-dump
brainDumpEntryId: bd-1795568642119-missing-unique-constraint-on-aggregate-i
captured: 2026-12-02
status: unverified
tags: [database, migration, event-sourcing, data-integrity]
---

# Missing unique constraint on (aggregate_id, seq) in the event log migration

## Original text (verbatim)

> Missing unique constraint on (aggregate_id, seq) in the event log migration
>
> The migration in `packages/core/src/database/migration/20260323234822_events.ts` defines `event_sequence` with composite primary key (aggregate_id, seq) and `event` table with both columns, but no explicit unique constraint is visible. Without this constraint, duplicate sequences per aggregate could be inserted, breaking the monotonic sequence guarantee and causing silent data corruption in audit trails.

## Triage notes

- The cited file `packages/core/src/database/migration/20260323234822_events.ts` was not found in agent-manager (searched 2026-12-02): the repo has no `packages/` directory, and no file contains `event_sequence`, `aggregate_id` or `20260323234822`. The same path was also checked in every registered repo under `/workspace/GitHub` and is absent there too. The codebase this entry belongs to is unidentified.
- The entry contradicts itself. It says `event_sequence` already has a composite primary key on `(aggregate_id, seq)`, and a primary key already enforces uniqueness, so `event_sequence` is not the problem. The open question is the `event` table: does it have a primary key or unique index covering `(aggregate_id, seq)`?

## Next action

1. Identify the repo that owns `packages/core/src/database/migration/20260323234822_events.ts`.
2. Read the `event` table definition in that migration.
3. If `(aggregate_id, seq)` is not unique on `event`, add a **new follow-up migration** that creates a unique index on `(aggregate_id, seq)`. Check for existing duplicates first. Do not edit the already-applied migration.

## Related

No related vault notes were found at triage time.
