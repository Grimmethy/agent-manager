"""Unit tests for python/dashboard/chat_sessions._context_log_block's boundary guard.

The retriever is monkeypatched on the context_log_retrieval module, so nothing touches a
real Second Brain vault or any live system.
Run from the repo root with:
    python3 -m unittest discover -s python/tests -p 'test_chat_sessions_context_block.py' -v
"""

import os
import sys
import unittest

_DASHBOARD_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'dashboard'))
if _DASHBOARD_DIR not in sys.path:
    sys.path.insert(0, _DASHBOARD_DIR)

import context_log_retrieval as clr  # noqa: E402
import chat_sessions  # noqa: E402


def _session_with_ref(ref='T-1'):
    return {
        'repoRoot': '/tmp/example-project',
        'transcript': [{'role': 'user', 'text': f'TASK-REF: {ref}', 'timestamp': 'x'}],
    }


class ContextLogBlockGuardTests(unittest.TestCase):
    def setUp(self):
        self._orig_retrieve = clr.retrieve_context_logs
        self._orig_env = os.environ.get('SECOND_BRAIN_DIR')
        os.environ['SECOND_BRAIN_DIR'] = '/tmp/example-vault'
        self.calls = []

    def tearDown(self):
        clr.retrieve_context_logs = self._orig_retrieve
        if self._orig_env is None:
            os.environ.pop('SECOND_BRAIN_DIR', None)
        else:
            os.environ['SECOND_BRAIN_DIR'] = self._orig_env

    def _patch(self, fake):
        def wrapper(*args, **kwargs):
            self.calls.append((args, kwargs))
            return fake(*args, **kwargs)
        clr.retrieve_context_logs = wrapper

    def test_normal_string_under_cap_returned_unchanged(self):
        text = '- **2026-01-01T00:00:00Z** line -- [[example-project]] (task `T-1`)\n[context-log audit] injected: s@x'
        self._patch(lambda *a, **k: (text, []))
        self.assertLess(len(text), clr.CONTEXT_LOG_CHAR_CAP)
        self.assertEqual(chat_sessions._context_log_block(_session_with_ref()), text)

    def test_non_string_return_yields_empty(self):
        self._patch(lambda *a, **k: (['not', 'a', 'string'], []))
        self.assertEqual(chat_sessions._context_log_block(_session_with_ref()), '')

    def test_over_cap_string_yields_empty(self):
        big = 'x' * (clr.CONTEXT_LOG_CHAR_CAP + 1)
        self._patch(lambda *a, **k: (big, []))
        self.assertEqual(chat_sessions._context_log_block(_session_with_ref()), '')

    def test_raised_exception_yields_empty_and_does_not_propagate(self):
        def boom(*a, **k):
            raise RuntimeError('simulated retriever failure')
        self._patch(boom)
        self.assertEqual(chat_sessions._context_log_block(_session_with_ref()), '')

    def test_no_task_ref_yields_empty_without_calling_retriever(self):
        self._patch(lambda *a, **k: ('should not be used', []))
        session = {'repoRoot': '/tmp/example-project', 'transcript': []}
        self.assertEqual(chat_sessions._context_log_block(session), '')
        self.assertEqual(self.calls, [])


    def test_exactly_cap_string_returned_unchanged(self):
        # Boundary: the guard drops only text strictly longer than the cap.
        text = 'x' * clr.CONTEXT_LOG_CHAR_CAP
        self._patch(lambda *a, **k: (text, []))
        self.assertEqual(chat_sessions._context_log_block(_session_with_ref()), text)

    def test_retriever_receives_session_task_ref(self):
        self._patch(lambda *a, **k: ('', []))
        chat_sessions._context_log_block(_session_with_ref('T-9'))
        self.assertEqual(len(self.calls), 1)
        args, kwargs = self.calls[0]
        self.assertEqual(kwargs.get('task_ref'), 'T-9')

    def test_none_text_yields_empty(self):
        self._patch(lambda *a, **k: (None, []))
        self.assertEqual(chat_sessions._context_log_block(_session_with_ref()), '')


if __name__ == '__main__':
    unittest.main()
