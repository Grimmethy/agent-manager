"""What a test run of drafted code is given: what a test needs, never the dashboard's own environment. Twin of src/lib/test-env.js."""
import os
import subprocess
import tempfile


def test_env(home):
    tmp = os.path.join(home, "tmp")
    os.makedirs(tmp, exist_ok=True)
    with open(os.path.join(home, ".gitconfig"), "w", encoding="utf-8") as f:
        f.write("[user]\n\tname = drafted-test\n\temail = drafted-test@localhost\n")
    return {
        "PATH": os.environ.get("PATH") or os.defpath, "LANG": "C.UTF-8", "OLLAMA_URL": "http://127.0.0.1:9",
        "HOME": home, "TMPDIR": tmp, "AGENT_MANAGER_REPO_ROOT": home, "AGENT_MANAGER_APPLY_REPO_ROOT": home,
        "AGENT_MANAGER_PIPELINE_DIR": os.path.join(home, "pipeline"),
    }


def run(command, cwd, timeout=300):
    """subprocess.run of a shell command in cwd with a scratch home of its own."""
    with tempfile.TemporaryDirectory(prefix="drafted-test-") as home:
        return subprocess.run(command, shell=True, cwd=cwd, env=test_env(home), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
