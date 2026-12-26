"""Three-valued verdict for a gate rejection, with a state-unchanged assertion.

Verdicts:
  PASS          the gate rejected the item with the exact expected reason and
                queue/draft state is identical before and after the call.
  FAIL          the gate accepted the item, rejected it for another reason, or
                changed queue/draft state while rejecting.
  INCONCLUSIVE  the run could not decide: worker timeout, busy queue, or a
                crashed local model. Reported with its own exit code.

Exit codes (main): 0 all PASS, 1 any FAIL, 3 any INCONCLUSIVE (no FAIL).

The gates here are stubs. The real acceptance gate (src/acceptance-command-gate.js)
returns no fixed rejection reason, so these tests pin the verdict logic and the
queue/draft snapshot discipline; they do not call node, the network, or a model.
"""

import json
import sys
import unittest

PASS = "PASS"
FAIL = "FAIL"
INCONCLUSIVE = "INCONCLUSIVE"
EXIT_CODES = {PASS: 0, FAIL: 1, INCONCLUSIVE: 3}

EXPECTED_REASON = "acceptance command failed: rejected by gate"


def snapshot(state):
    """Stable serialisation of queue and draft state for before/after comparison."""
    return json.dumps(state, sort_keys=True)


def classify(outcome, expected_reason, before, after):
    """Return (verdict, note) for one gate call.

    outcome is the gate's result dict. An infrastructure failure is marked by an
    "infra" key holding the cause (for example "worker timeout").
    """
    infra = outcome.get("infra")
    if infra:
        return INCONCLUSIVE, infra
    if before != after:
        return FAIL, "queue or draft state changed across the rejected call"
    if outcome.get("ok"):
        return FAIL, "gate accepted the item"
    reason = outcome.get("reason", "")
    if reason != expected_reason:
        return FAIL, "rejected for a different reason: %r" % (reason,)
    return PASS, "rejected with the expected reason"


def run_gate(gate, item, state):
    """Run one gate call and return (outcome, before, after) snapshots."""
    before = snapshot(state)
    outcome = gate(item, state)
    after = snapshot(state)
    return outcome, before, after


def reject_gate(item, state):
    return {"ok": False, "reason": EXPECTED_REASON}


def process_gate(item, state):
    """Stub for a normal item: it is queued and its draft reaches done."""
    state["queue"].append(item["id"])
    state["drafts"][item["id"]] = "done"
    return {"ok": True, "reason": ""}


def new_state():
    return {"queue": [], "drafts": {}}


class GateVerdictTests(unittest.TestCase):

    def test_expected_reason_rejection_is_pass(self):
        state = new_state()
        outcome, before, after = run_gate(reject_gate, {"id": "bad"}, state)
        verdict, _ = classify(outcome, EXPECTED_REASON, before, after)
        self.assertEqual(verdict, PASS)

    def test_rejection_leaves_snapshots_equal(self):
        state = new_state()
        _, before, after = run_gate(reject_gate, {"id": "bad"}, state)
        self.assertEqual(before, after)

    def test_accepted_item_is_fail(self):
        state = new_state()
        outcome, before, after = run_gate(process_gate, {"id": "ok"}, state)
        verdict, _ = classify(outcome, EXPECTED_REASON, before, after)
        self.assertEqual(verdict, FAIL)

    def test_different_reason_is_fail(self):
        def other(item, state):
            return {"ok": False, "reason": "some unrelated message"}
        state = new_state()
        outcome, before, after = run_gate(other, {"id": "bad"}, state)
        verdict, _ = classify(outcome, EXPECTED_REASON, before, after)
        self.assertEqual(verdict, FAIL)

    def test_state_change_while_rejecting_is_fail(self):
        def mutating(item, state):
            state["queue"].append(item["id"])
            return {"ok": False, "reason": EXPECTED_REASON}
        state = new_state()
        outcome, before, after = run_gate(mutating, {"id": "bad"}, state)
        verdict, _ = classify(outcome, EXPECTED_REASON, before, after)
        self.assertEqual(verdict, FAIL)

    def test_worker_timeout_is_inconclusive(self):
        state = new_state()
        verdict, note = classify({"infra": "worker timeout"}, EXPECTED_REASON,
                                 snapshot(state), snapshot(state))
        self.assertEqual((verdict, note), (INCONCLUSIVE, "worker timeout"))

    def test_busy_queue_is_inconclusive(self):
        state = new_state()
        verdict, note = classify({"infra": "busy queue"}, EXPECTED_REASON,
                                 snapshot(state), snapshot(state))
        self.assertEqual((verdict, note), (INCONCLUSIVE, "busy queue"))

    def test_crashed_model_is_inconclusive(self):
        state = new_state()
        verdict, note = classify({"infra": "crashed local model"}, EXPECTED_REASON,
                                 snapshot(state), snapshot(state))
        self.assertEqual((verdict, note), (INCONCLUSIVE, "crashed local model"))

    def test_verdicts_have_distinct_exit_codes(self):
        self.assertEqual(len(set(EXIT_CODES.values())), 3)

    def test_inconclusive_does_not_use_fail_code(self):
        self.assertNotEqual(EXIT_CODES[INCONCLUSIVE], EXIT_CODES[FAIL])

    def test_follow_up_item_processes_after_rejection(self):
        state = new_state()
        run_gate(reject_gate, {"id": "bad"}, state)
        outcome, _, _ = run_gate(process_gate, {"id": "follow-up"}, state)
        self.assertTrue(outcome.get("ok"))
        self.assertEqual(state["drafts"]["follow-up"], "done")
        self.assertIn("follow-up", state["queue"])
        self.assertNotIn("bad", state["queue"])


def main(argv=None):
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if result.failures:
        return EXIT_CODES[FAIL]
    if result.errors:
        return EXIT_CODES[INCONCLUSIVE]
    return EXIT_CODES[PASS]


if __name__ == "__main__":
    sys.exit(main())
