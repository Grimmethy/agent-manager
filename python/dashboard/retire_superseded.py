'''Retire a stuck task as superseded by a merged task or branch (HUB0501 2/4).

Works on the real dashboard queue: one JSON file per task at queue/<state>/<task_id>.json.
There is no aggregate store file.

Retiring moves the exact record in queue/needs-clarification/ or queue/blocked/ to
queue/done/_archived_no_action/<task_id>.json with status 'superseded', superseded_by,
terminalDisposition 'superseded' and one 'retired_superseded' history event. The replacement
must be an exact task id with a record in queue/done/ or a dated queue/done/_archived/<YYYY-MM>/
bucket, or a branch equal to stacked.branch of such a record that has mergedAt.

A refusal changes no record and appends one {type 'retire_refused', task_id, reason, ts} line
to queue/retire-refused.jsonl. An exclusive lock (queue/.retire-superseded.lock) serialises writers.
'''
import fcntl
import json
import logging
import os
import re
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger(__name__)

RETIRABLE_STATES = ('needs-clarification', 'blocked')
ARCHIVE_PARTS = ('done', '_archived_no_action')
REFUSED_LOG = 'retire-refused.jsonl'
LOCK_NAME = '.retire-superseded.lock'
_ID_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]*')


def _now():
    return datetime.now(timezone.utc).isoformat()


def _load_object(path):
    '''Return the JSON object at path. Raises OSError or ValueError when it cannot be read as an object.'''
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError('not a JSON object')
    return data


@contextmanager
def _queue_lock(queue_dir):
    lock_fd = os.open(str(queue_dir / LOCK_NAME), os.O_CREAT | os.O_RDWR, 0o644)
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


def _refuse(queue_dir, task_id, reason):
    '''Append one retire_refused line and return the failure answer. No record is changed.'''
    line = json.dumps({'type': 'retire_refused', 'task_id': task_id, 'reason': reason, 'ts': _now()})
    try:
        with open(queue_dir / REFUSED_LOG, 'a', encoding='utf-8') as fh:
            fh.write(line + '\n')
    except OSError as exc:
        log.error('could not record the retire refusal for %r in %s: %s', task_id, REFUSED_LOG, exc)
    return {'ok': False, 'error': reason}


def _done_record_paths(queue_dir):
    done = queue_dir / 'done'
    paths = sorted(done.glob('*.json')) if done.is_dir() else []
    archived = done / '_archived'
    if archived.is_dir():
        paths += sorted(archived.glob('*/*.json'))
    return paths


def _replacement_exists(queue_dir, replacement):
    '''True when replacement is an exact done task id, or the branch of a merged done task.'''
    done = queue_dir / 'done'
    if _ID_RE.fullmatch(replacement):
        if (done / f'{replacement}.json').is_file():
            return True
        archived = done / '_archived'
        if archived.is_dir() and any(p.is_file() for p in archived.glob(f'*/{replacement}.json')):
            return True
    for path in _done_record_paths(queue_dir):
        try:
            rec = _load_object(path)
        except (OSError, ValueError):
            continue
        stacked = rec.get('stacked')
        if isinstance(stacked, dict) and stacked.get('branch') == replacement and rec.get('mergedAt'):
            return True
    return False


def _source(queue_dir, task_id):
    '''(from_state, path, None) for the one retirable file holding task_id, else (None, None, reason).'''
    holders = [s for s in RETIRABLE_STATES if (queue_dir / s / f'{task_id}.json').is_file()]
    if not holders:
        return None, None, f'task {task_id} is not in needs-clarification or blocked'
    if len(holders) > 1:
        names = ' and '.join(holders)
        return None, None, f'task {task_id} is in more than one retirable state ({names})'
    from_state = holders[0]
    return from_state, queue_dir / from_state / f'{task_id}.json', None


def _retire_locked(queue_dir, task_id, replacement, actor):
    if not isinstance(task_id, str) or not _ID_RE.fullmatch(task_id):
        return _refuse(queue_dir, task_id, f'{task_id!r} is not a valid task id')
    if not isinstance(replacement, str) or not replacement.strip():
        return _refuse(queue_dir, task_id, 'replacement must be a non-empty task id or branch')
    replacement = replacement.strip()
    from_state, src, problem = _source(queue_dir, task_id)
    if problem is not None:
        return _refuse(queue_dir, task_id, problem)
    try:
        record = _load_object(src)
    except (OSError, ValueError) as exc:
        return _refuse(queue_dir, task_id, f'record for {task_id} in {from_state} is unreadable or not an object: {exc}')
    if not _replacement_exists(queue_dir, replacement):
        return _refuse(queue_dir, task_id, f'replacement {replacement} is not a done task id or the branch of a merged done task')
    dest = queue_dir.joinpath(*ARCHIVE_PARTS) / f'{task_id}.json'
    if dest.exists():
        return _refuse(queue_dir, task_id, f'an archived copy of {task_id} already exists')
    history = record.get('history', [])
    if not isinstance(history, list):
        return _refuse(queue_dir, task_id, f'record for {task_id} has a history that is not a list')
    now = _now()
    record['status'] = 'superseded'
    record['superseded_by'] = replacement
    record['terminalDisposition'] = 'superseded'
    history.append({'stage': 'retired_superseded', 'type': 'retired_superseded', 'actor': actor,
                    'from_state': from_state, 'replacement': replacement, 'at': now, 'ts': now})
    record['history'] = history
    dest.parent.mkdir(parents=True, exist_ok=True)
    _atomic_write_json(dest, record)
    try:
        src.unlink()
    except OSError as exc:
        try:
            dest.unlink()
        except OSError:
            pass
        return _refuse(queue_dir, task_id, f'could not remove {src.name} from {from_state} after archiving: {exc}')
    return {'ok': True, 'task_id': task_id, 'replacement': replacement}


def retire_as_superseded(queue_dir, task_id, replacement, actor):
    '''Move the exact-id task from needs-clarification or blocked to queue/done/_archived_no_action as superseded.

    Returns {'ok': True, 'task_id', 'replacement'} on success, else {'ok': False, 'error': reason}.
    A refusal appends one retire_refused line and changes no record. A lock or write failure is
    reported as an error and nothing is left half-moved.
    '''
    queue_dir = Path(queue_dir)
    try:
        with _queue_lock(queue_dir):
            return _retire_locked(queue_dir, task_id, replacement, actor)
    except OSError as exc:
        return {'ok': False, 'error': f'could not lock or write the queue: {exc}'}
