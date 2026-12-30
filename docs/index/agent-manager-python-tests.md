# agent-manager: python/tests/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## test

- `python/tests/test_chat_completed.py` -- Unit tests verifying that chat sessions stored in the agent manager's chat-sessions JSON file appear as chat-sourced rows in the completed tasks log and its API endpoint.
- `python/tests/test_chat_run_log.py` -- Tests that verify chat sessions appear in the run log under instance_id 'chat' and stay out of worker and reviewer lanes.
- `python/tests/test_context_log_retrieval.py` -- Unit tests for the retrieve_context_logs function, checking that it pulls the right chat context log lines for a project and task and respects the character cap.
- `python/tests/test_critical_state_run_node.py` -- The file holds unittest tests that check the critical-state route runner calls node without a timeout, passes a copy of os.environ, and runs the critical script, with subprocess.run mocked.
- `python/tests/test_gate_verdict.py` -- Python unittest file that classifies gate rejections as PASS, FAIL, or INCONCLUSIVE, checks queue and draft state is unchanged, and maps verdicts to exit codes.
- `python/tests/test_piece_merge_route.py` -- Unit tests for the piece-level merge gate, checking that a piece branch is judged by its own readyToMerge status rather than the whole hub's.
- `python/tests/test_premium_survival.py` -- Regression tests confirming that premium-priority settings (premiumPriority, premiumSetBy, premiumSetAt) survive requeue, resolve, and answer task transitions, including under concurrent threads.
- `python/tests/test_questions_stalled_page.py` -- This Python test file checks the stalled-case view of a question CLI by writing temporary pipeline JSON records, running 'node src/question.js cases', and asserting the outcomes, case contents, and usage handling.
<!-- wiki-index:end -->
