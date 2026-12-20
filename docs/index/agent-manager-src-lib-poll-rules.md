# agent-manager: src/lib/poll-rules/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## bat

- `src/lib/poll-rules/bat.rules.js` -- Poll-detection rules for Windows batch files (.bat and .cmd) that flag delay loops jumping back via goto and scheduled-task creation.
- `src/lib/poll-rules/bat.rules.test.js` -- This file is a Node.js test suite that checks a Windows batch-file rules table, verifying it flags retry-forever polling loops and scheduled-task creation while ignoring one-shot delays and comments.

## config

- `src/lib/poll-rules/config.rules.js` -- Lint rules for config files that flag interval-like settings (such as 'intervalMs' or 'poll_seconds') and file-watcher scripts in package.json, as informational notes that never fail a gate.
- `src/lib/poll-rules/config.rules.test.js` -- Tests for a lint rule table that flags polling-interval config keys and watch-mode npm scripts in config files, using synthetic positive and real-file negative fixtures.

## js

- `src/lib/poll-rules/js.rules.js` -- Defines JavaScript/TypeScript poll-detection rules that flag setInterval, self-rearming timeouts, sleep loops, and periodic git or directory listings.
- `src/lib/poll-rules/js.rules.test.js` -- Tests that verify a JavaScript polling-detection rule table, checking that each rule kind (set-interval, self-rearming-timeout, sleep-loop, listing-in-tick) fires on positive examples and stays silent on negative ones.

## ps1

- `src/lib/poll-rules/ps1.rules.js` -- PowerShell poll-detection rules that flag 'Start-Sleep' calls inside unbounded loops and scheduled-task registrations as polling, per ADR-0024.
- `src/lib/poll-rules/ps1.rules.test.js` -- Test file for the PS1 poll-detection rules, checking that the sleep-loop and scheduled-task rules flag polling patterns and ignore one-shot waits, loops, and comments.

## py

- `src/lib/poll-rules/py.rules.js` -- Defines poll-detection rules for Python source files, flagging sleeps or waits inside unbounded loops and scheduled or re-armed timers as polling.
- `src/lib/poll-rules/py.rules.test.js` -- Unit tests for the Python poll-detection rules, checking that sleep loops, scheduled timers, and wait loops are flagged as polls while retry waits and deadline-bounded waits are not.

## schedule

- `src/lib/poll-rules/schedule.rules.js` -- A rule file that flags interval entries added to schedule.json as new polls, reported as info-level and never failing a gate.
- `src/lib/poll-rules/schedule.rules.test.js` -- Tests for the schedule rules that detect interval-based polling entries in schedule.json files and their diffs, and summarize registry polls.

## sh

- `src/lib/poll-rules/sh.rules.js` -- Poll-detection rules for shell scripts that flag 'sleep' calls inside unbounded loops and 'watch' commands, per ADR-0024.
- `src/lib/poll-rules/sh.rules.test.js` -- Node.js test suite for a shell-script "sleep poll" detector rule table, with positive and negative fixtures drawn from real and synthetic scripts.

## sql

- `src/lib/poll-rules/sql.rules.js` -- It defines poll-detection rules for SQL files, flagging 'pg_sleep' calls inside unbounded PL/pgSQL loops and 'cron.schedule' calls.
- `src/lib/poll-rules/sql.rules.test.js` -- Tests that check a SQL poll-detection rule set, which flags pg_sleep loops and pg_cron schedule calls while ignoring bounded loops, comments, and strings.

## systemd

- `src/lib/poll-rules/systemd.rules.js` -- Poll-detection rules for systemd units that flag periodic timer triggers and oneshot services set to restart forever.
- `src/lib/poll-rules/systemd.rules.test.js` -- Tests for the systemd poll-detection rules, checking that timer and restart-loop patterns are flagged while supervised daemons and workers are not.

## yaml

- `src/lib/poll-rules/yaml.rules.js` -- Defines poll-detection rules for YAML files, flagging GitHub Actions cron schedules and Docker Compose healthcheck intervals.
- `src/lib/poll-rules/yaml.rules.test.js` -- Its a Node.js test file that checks the YAML poll-detection rules, flagging cron schedules and healthcheck intervals while ignoring commented, misplaced, or annotated cases.
<!-- wiki-index:end -->
