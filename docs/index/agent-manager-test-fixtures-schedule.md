# agent-manager: test/fixtures/schedule/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `test/fixtures/schedule/bad-hhmm.json` -- Test fixture with a malformed schedule entry using an invalid 24:00 time, for checking that the scheduler rejects bad HH:MM values.
- `test/fixtures/schedule/duplicate-id.json` -- A test fixture containing a JSON schedule with two entries sharing the same id "a", used to check duplicate-id handling.
- `test/fixtures/schedule/invalid-json.json.txt` -- A fixture of intentionally malformed JSON (with a trailing comma) used to test how a schedule parser handles invalid input.
- `test/fixtures/schedule/missing-replaceWith.json` -- A test fixture with a schedule entry lacking a replaceWith field, used to check how that missing field is handled.
- `test/fixtures/schedule/unknown-key.json` -- A JSON test fixture with one schedule entry containing an unrecognized "extra" key, used to check how schedule parsing handles unknown fields.
- `test/fixtures/schedule/valid.json` -- Test fixture with sample schedule entries (one timed queue task and one recurring shell command) for validating schedule-file parsing.
<!-- wiki-index:end -->
