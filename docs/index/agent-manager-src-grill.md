# agent-manager: src/grill/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## accept

- `src/grill/accept-window.js` -- Decides whether a grill question kind can be auto-accepted based on the last 100 owner answers, filing an investigation task if a kind drops back below 95%.
- `src/grill/accept-window.test.js` -- Tests that verify the auto-accept window logic for grill question kinds, including when a kind is handed back to the owner and which kinds never auto-decide.

## facts

- `src/grill/facts-stage.js` -- Stage one of the Feature Forge grill run: it gathers unconfirmed facts about a feature slug into features/<slug>/grill/facts.md, asking no questions.
- `src/grill/facts-stage.test.js` -- Test file that checks the facts-stage orientation step writes a complete facts.md from a feature's request and repo files, and fails cleanly when request.md is missing.

## frontier

- `src/grill/frontier-stage.js` -- Generates numbered "frontier" grill questions with recommended answers from a feature's facts and decisions, writing each round to file and posting it to the panel.
- `src/grill/frontier-stage.test.js` -- Tests for the frontier stage of the grill workflow, checking that it writes numbered question rounds, handles empty and missing-input cases, and increments round numbers.

## items

- `src/grill/items-stage.js` -- Stage 5 of the grill pipeline turns feature decisions into checklist items, checks their repo paths and test commands, and writes a proposal file for the owner to apply.
- `src/grill/items-stage.test.js` -- Tests that check the items stage turns grill decisions into a checklist-diff proposal, flagging items with missing files, failing test commands, or overlong titles.

## record

- `src/grill/record-stage.js` -- Parses owner answers from a grill round file, appends them to decisions.md and cases.jsonl, then queues the next frontier.
- `src/grill/record-stage.test.js` -- This test file checks that the grill record stage parses round-file answers, saves them to decisions.md and cases.jsonl, classifies answers, and handles error cases.

## wait

- `src/grill/wait-stage.js` -- Placeholder stage for a grill run that returns a "waiting" status and leaves the owner's answers to trigger the record stage via a callback.
- `src/grill/wait-stage.test.js` -- Tests that the wait-stage module returns a waiting status and rejects calls missing the onAnswers callback or featuresRoot.

## other

- `src/grill/question-kinds.js` -- Classifies grill questions into deterministic kinds (money, deletion, design, naming, etc.) via ordered keyword rules, defaulting unmatched questions to 'design' so they are never auto-decided.
<!-- wiki-index:end -->
