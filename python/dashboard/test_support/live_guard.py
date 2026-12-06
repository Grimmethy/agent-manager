"""Guard against running the dashboard test suite from a LIVE checkout.

Running `python -m unittest` from the live agent-manager checkout (where
agent-manager.env, projects.json, and the pipeline's queue/instances/ live)
overlaps with a real pipeline and can rewrite state files. This is invisible
when run from a worktree because the worktree has its own copy of those files.

The guard checks:
1. If AGENT_MANAGER_ALLOW_LIVE_TESTS is set -> ALLOW (escape hatch)
2. Otherwise, check if PACKAGE_ROOT has both agent-manager.env AND a running
   pipeline (detected by presence of instances/ directory with heartbeat files)
3. If both conditions are met -> REFUSE with SystemExit

This prevents the 2026-10-03 incident where running tests from the live
checkout overlapped with a pipeline restart and rewrote env/registry/history
files in the same second.
"""
import os
import sys
from pathlib import Path


def check_live_checkout():
    """Refuse to run tests from a LIVE checkout unless AGENT_MANAGER_ALLOW_LIVE_TESTS is set.
    
    Raises SystemExit with a clear message if the suite is running from a live
    checkout where agent-manager.env exists AND a pipeline is running (detected
    by presence of instances/ directory with heartbeat files).
    
    The escape hatch AGENT_MANAGER_ALLOW_LIVE_TESTS should only be used when you
    know what you're doing (e.g., CI where the checkout is fresh, or when you
    want to test the guard itself).
    """
    # Escape hatch: if the env var is set, allow running (for CI or deliberate testing)
    if os.environ.get("AGENT_MANAGER_ALLOW_LIVE_TESTS"):
        return
    
    # Check if we're in the live checkout
    package_root = Path(__file__).resolve().parent.parent.parent  # repo root
    
    # Check for agent-manager.env (the env file that gets rewritten on pipeline restart)
    env_file = package_root / "agent-manager.env"
    if not env_file.exists():
        # No env file -> not a live checkout, or a fresh clone without pipeline config
        return
    
    # Check for running pipeline (instances/ directory with heartbeat files)
    # This is the key indicator: a live pipeline has written heartbeat files
    pipeline_dir = package_root / "pipeline"
    instances_dir = pipeline_dir / "instances"
    
    if not instances_dir.is_dir():
        # No instances directory -> no pipeline has ever run here
        return
    
    # Check if there are any heartbeat files (indicates a running/recently-run pipeline)
    heartbeat_files = list(instances_dir.glob("*.json"))
    if not heartbeat_files:
        # Empty instances/ directory -> pipeline was cleaned up, not live
        return
    
    # Both conditions met: live checkout with running pipeline
    message = (
        "REFUSED: dashboard tests detected a LIVE checkout.\n\n"
        "Running the test suite from the live agent-manager checkout can overlap\n"
        "with a running pipeline and rewrite state files (agent-manager.env,\n"
        "projects.json, project-history.json, queue/*.json, instances/*.json).\n\n"
        "This is invisible when run from a worktree because the worktree has its\n"
        "own copy of those files. The live checkout is the running pipeline's\n"
        "source and queue directory.\n\n"
        "To fix this:\n"
        "  1. Run tests from a worktree: git worktree add ../agent-manager-wt\n"
        "  2. Or set AGENT_MANAGER_ALLOW_LIVE_TESTS=1 (only for CI or deliberate testing)\n\n"
        f"Detected: {env_file} exists, {len(heartbeat_files)} heartbeat file(s) in {instances_dir}\n"
    )
    
    print(message, file=sys.stderr)
    sys.exit(1)
