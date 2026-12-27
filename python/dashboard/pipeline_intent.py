'''FF-1/1c: the pipeline-intent record (~/.local/state/agent-manager/pipeline-intent.json).

The dashboard writes it at the moment the pipeline is started, stopped, paused for forge mode or resumed. A crash writes nothing, so a leftover 'running' is the signal the recovery pass reads. Written atomically (temp file, fsync, os.replace). A failed write logs one line and returns False: it never raises, so it can never break a start or a stop.
'''
import json
import logging
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

logger = logging.getLogger(__name__)


def intent_path():
    return Path(os.environ.get('HOME') or '~').expanduser() / '.local/state/agent-manager/pipeline-intent.json'


def _write_atomic(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix='.pipeline-intent-', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(payload, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError as cleanup_exc:
            logger.warning('pipeline-intent temp file %s could not be removed: %s', tmp, cleanup_exc)
        raise


def write_intent(state, repo_path, include_apply, skip_push, path=None):
    target = Path(path) if path else intent_path()
    payload = {
        'state': state,
        'path': repo_path or '',
        'includeApply': bool(include_apply),
        'skipPush': bool(skip_push),
        'at': datetime.now(timezone.utc).isoformat(),
    }
    try:
        _write_atomic(target, payload)
        return True
    except Exception as exc:  # noqa: BLE001 -- a failed intent write must never break a start or a stop
        logger.warning('pipeline-intent write to %s failed (state %s): %s', target, state, exc)
        return False


def read_state(path=None):
    try:
        return json.loads((Path(path) if path else intent_path()).read_text(encoding='utf-8')).get('state')
    except Exception:  # noqa: BLE001 -- missing or unreadable means no recorded state
        return None


def transition(expected, new_state, repo_path, include_apply, skip_push, path=None):
    '''Writes new_state only when the record currently says expected, so a pipeline stopped on purpose is never flipped to running by a resume.'''
    if read_state(path) != expected:
        return False
    return write_intent(new_state, repo_path, include_apply, skip_push, path=path)


def _env_fields():
    return (
        os.environ.get('AGENT_MANAGER_REPO_ROOT', ''),
        os.environ.get('AGENT_MANAGER_INCLUDE_APPLY', 'false') == 'true',
        os.environ.get('AGENT_MANAGER_APPLY_SKIP_PUSH', 'true') == 'true',
    )


def write_from_env(state):
    repo, include_apply, skip_push = _env_fields()
    return write_intent(state, repo, include_apply, skip_push)


def transition_from_env(expected, new_state):
    repo, include_apply, skip_push = _env_fields()
    return transition(expected, new_state, repo, include_apply, skip_push)
