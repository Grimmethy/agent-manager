'''Retire a stuck task as superseded by a merged task or branch (HUB0501 1/4).

Store layout read and written here (one JSON object at store_path):
  {"<state>": {"<task_id>": record}}  active sections, e.g. needs-clarification, blocked, done
  "archived": {"<task_id>": record}   retired records
  "history": [event, ...]              appended events
'''
import fcntl
import json
import os
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

RETIRABLE_STATES = ('needs-clarification', 'blocked')
DONE_STATE = 'done'
ARCHIVED_KEY = 'archived'
HISTORY_KEY = 'history'


class StoreError(RuntimeError):
    '''The store is missing, unparseable or has an unexpected shape. Nothing is written.'''


def _now():
    return datetime.now(timezone.utc).isoformat()


def _read_strict(store_path):
    if not store_path.exists():
        raise StoreError(f'store {store_path.name} does not exist')
    try:
        data = json.loads(store_path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        raise StoreError(f'store {store_path.name} is unreadable or corrupt: {exc}') from exc
    if not isinstance(data, dict):
        raise StoreError(f'store {store_path.name} is not a JSON object')
    if not isinstance(data.get(HISTORY_KEY, []), list):
        raise StoreError(f'store {store_path.name} has a history that is not a list')
    if not isinstance(data.get(ARCHIVED_KEY, {}), dict):
        raise StoreError(f'store {store_path.name} has an archived section that is not an object')
    return data


@contextmanager
def _store_lock(store_path):
    lock_fd = os.open(str(store_path.with_name(store_path.name + '.lock')), os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def _atomic_write_json(path, data):
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + '.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _check(data, task_id, replacement):
    '''Return (from_state, None) when every check passes, else (None, reason) for the first failure.'''
    holders = [s for s, sec in data.items()
               if s not in (ARCHIVED_KEY, HISTORY_KEY) and isinstance(sec, dict) and task_id in sec]
    if not holders:
        return None, f'task {task_id} is not in the store'
    if len(holders) > 1:
        return None, f'task {task_id} appears in more than one section'
    from_state = holders[0]
    if from_state not in RETIRABLE_STATES:
        return None, f'task {task_id} is in {from_state}, not needs-clarification or blocked'
    if not isinstance(data[from_state][task_id], dict):
        return None, f'record for {task_id} is not an object'
    if not isinstance(replacement, str) or not replacement.strip():
        return None, 'replacement must be a non-empty task id or branch'
    done = data.get(DONE_STATE)
    if not isinstance(done, dict) or replacement not in done:
        return None, f'replacement {replacement} is not a done task'
    return from_state, None


def retire_as_superseded(store_path, task_id, replacement, actor):
    '''Move the exact-id task from needs-clarification or blocked into archived as superseded.

    Returns {'ok': True, 'task_id', 'replacement'} on success, else {'ok': False, 'error': message}.
    A failed check appends one retire_refused event and changes no record. An unreadable or
    misshapen store is refused and not written.
    '''
    store_path = Path(store_path)
    if not store_path.exists():
        return {'ok': False, 'error': f'store {store_path.name} does not exist'}
    try:
        with _store_lock(store_path):
            try:
                data = _read_strict(store_path)
            except StoreError as exc:
                return {'ok': False, 'error': str(exc)}
            from_state, problem = _check(data, task_id, replacement)
            if problem is not None:
                data.setdefault(HISTORY_KEY, []).append(
                    {'type': 'retire_refused', 'reason': problem, 'ts': _now()})
                _atomic_write_json(store_path, data)
                return {'ok': False, 'error': problem}
            record = data[from_state].pop(task_id)
            record['status'] = 'superseded'
            record['superseded_by'] = replacement
            data.setdefault(ARCHIVED_KEY, {})[task_id] = record
            data.setdefault(HISTORY_KEY, []).append({
                'type': 'retired_superseded', 'actor': actor, 'from_state': from_state,
                'replacement': replacement, 'ts': _now()})
            _atomic_write_json(store_path, data)
    except OSError as exc:
        return {'ok': False, 'error': f'could not lock or write the store: {exc}'}
    return {'ok': True, 'task_id': task_id, 'replacement': replacement}
