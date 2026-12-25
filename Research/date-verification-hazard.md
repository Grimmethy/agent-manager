# Date verification hazard

## Finding

A task cites a "previous deep-dive pass" without giving its date. Any date in the source finding (commit dates, release dates, linked URLs) may predate the current date by enough to make it stale. The entry text states the real current date as 2026-11-28, but the session date is 2026-12-05. This note uses 2026-12-05 as "now" and records the mismatch.

## Rule

- Before treating a finding as current, check each source date and linked URL against the real current date.
- The date of any "previous deep-dive pass" must be recorded explicitly in the note or task. A pass with no recorded date cannot be checked for staleness.

## Date note

- Entry text: 2026-11-28.
- Session date: 2026-12-05.
- Used for this note: 2026-12-05. The mismatch is logged here, not silently corrected.

## Links

- [[date-mismatch-in-task-framing]]
- [[pre-fact-check-validation]]

## Open questions

- Should the staleness check be advisory or a gate? This needs a human decision. No code change has been made.
