"""Test support utilities for the dashboard test suite.

Importing this package triggers the live-checkout guard to prevent running
tests from a live agent-manager checkout.
"""
from .live_guard import check_live_checkout  # noqa: F401 E402

# Trigger the guard on import
check_live_checkout()
