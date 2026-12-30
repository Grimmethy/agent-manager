# Lane registry admin: POST /api/lanes/validate, POST /api/lanes/dry-run, POST /api/lanes, POST /api/lanes/<id>/enabled, DELETE /api/lanes/<id>.
#
# Every write to lanes.json goes through write_lanes(): stage a temp file beside it, fsync, run `node src/lanes.js --validate` on it,
# keep exactly one lanes.json.bak, then os.replace() it into place. Nothing here calls Ollama: dry-runs run `node src/lane-health.js --dry-run`.
# Switch-on (an entry that becomes enabled) needs a clean dry-run record keyed by the SHA-256 of the exact bytes; switch-off is never gated.
# The host lane (the local:true entry from getLanes) can never be changed. reconcile_now() is the hook FF-1 fills in; until then it reports pending.

import hashlib
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from flask import Blueprint, jsonify, request

lanes_admin_bp = Blueprint('lanes-admin-bp', __name__)

REPO = Path(__file__).resolve().parents[3]
TMP_PREFIX = '.lanes.json.tmp-'
BAK_NAME = 'lanes.json.bak'
RECORD_NAME = 'lanes.dryrun.json'
NODE_TIMEOUT_S = 300


class LaneRefused(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


_reconcile_provider = None


def set_reconcile_provider(fn):
    global _reconcile_provider
    _reconcile_provider = fn


def reconcile_now():
    if _reconcile_provider is None:
        return {'state': 'pending', 'detail': 'no reconcile provider yet (FF-1 supplies it)'}
    return _reconcile_provider()


def lanes_path():
    return Path(os.environ.get('AGENT_MANAGER_LANES_PATH') or (REPO / 'lanes.json'))


def _norm_id(value):
    return '' if value is None else str(value).strip().lower()


def _was_enabled(entry):
    return isinstance(entry, dict) and entry.get('enabled') is not False


def serialize(entries):
    return (json.dumps(entries, indent=2) + chr(10)).encode('utf-8')


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def host_lane_id():
    done = subprocess.run(
        ['node', '-e', "const {getLanes}=require(`./src/lanes.js`);const h=getLanes().find((l)=>l.local);process.stdout.write(h?h.id:String())"],
        cwd=str(REPO), capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=os.environ.copy())
    host = done.stdout.strip()
    if done.returncode != 0 or not host:
        raise LaneRefused(500, 'could not determine the host lane id', detail=(done.stderr or '').strip()[-400:])
    return host.lower()


def read_entries():
    path = lanes_path()
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return []
    except OSError as exc:
        raise LaneRefused(500, f'cannot read {path}: {exc}')
    try:
        parsed = json.loads(raw)
    except ValueError as exc:
        raise LaneRefused(409, f'{path} is not valid JSON; refusing to overwrite it ({exc})')
    if isinstance(parsed, dict):
        parsed = parsed.get('lanes')
    if not isinstance(parsed, list):
        raise LaneRefused(409, f'{path} is not a lane list; refusing to overwrite it')
    return parsed


def read_record():
    path = lanes_path().parent / RECORD_NAME
    try:
        record = json.loads(path.read_bytes())
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def _unlink(path):
    if path is None:
        return
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def _stage(data, directory):
    fd, tmp = tempfile.mkstemp(dir=str(directory), prefix=TMP_PREFIX)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    except BaseException:
        _unlink(tmp)
        raise
    return tmp


def _cleanup_temps(directory):
    for stale in directory.glob(TMP_PREFIX + '*'):
        _unlink(str(stale))


def _atomic_write(path, data):
    tmp = _stage(data, path.parent)
    try:
        os.replace(tmp, path)
    except BaseException:
        _unlink(tmp)
        raise


def _node_validate(file):
    done = subprocess.run(['node', 'src/lanes.js', '--validate', file], cwd=str(REPO), capture_output=True, text=True,
                          timeout=NODE_TIMEOUT_S, env=os.environ.copy())
    return done.returncode, (done.stdout or done.stderr or '').strip()[-800:]


def _host_entries(entries, host):
    return [e for e in entries if isinstance(e, dict) and _norm_id(e.get('id')) == host]


def write_lanes(entries):
    host = host_lane_id()
    old = read_entries()
    if _host_entries(old, host) != _host_entries(entries, host):
        raise LaneRefused(409, 'refused: this change would touch the host lane')
    data = serialize(entries)
    path = lanes_path()
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True)
    _cleanup_temps(directory)
    tmp = _stage(data, directory)
    bak_tmp = None
    try:
        code, detail = _node_validate(tmp)
        if code != 0:
            raise LaneRefused(422, 'node validation rejected the candidate; lanes.json unchanged', detail=detail)
        if path.exists():
            bak_tmp = _stage(path.read_bytes(), directory)
            os.replace(bak_tmp, directory / BAK_NAME)
            bak_tmp = None
        os.replace(tmp, path)
        tmp = None
    finally:
        _unlink(tmp)
        _unlink(bak_tmp)
    return {'written': True, 'sha256': sha256_hex(data), 'reconcile': reconcile_now()}


def apply_change(candidate):
    old = read_entries()
    newly = ({_norm_id(e.get('id')) for e in candidate if _was_enabled(e)}
             - {_norm_id(e.get('id')) for e in old if _was_enabled(e)})
    if newly:
        sha = sha256_hex(serialize(candidate))
        record = read_record().get(sha)
        if not isinstance(record, dict) or record.get('clean') is not True:
            raise LaneRefused(409, 'switch-on refused: no clean dry-run record for these exact bytes; run POST /api/lanes/dry-run first',
                              sha256=sha, enabling=sorted(newly))
    return write_lanes(candidate)


def validate_candidate(entries):
    data = serialize(entries)
    directory = lanes_path().parent
    directory.mkdir(parents=True, exist_ok=True)
    tmp = _stage(data, directory)
    try:
        code, detail = _node_validate(tmp)
    finally:
        _unlink(tmp)
    return {'ok': code == 0, 'sha256': sha256_hex(data), 'detail': detail}


def dry_run_candidate(entries):
    data = serialize(entries)
    sha = sha256_hex(data)
    directory = lanes_path().parent
    directory.mkdir(parents=True, exist_ok=True)
    tmp = _stage(data, directory)
    try:
        done = subprocess.run(['node', 'src/lane-health.js', '--dry-run', tmp], cwd=str(REPO), capture_output=True, text=True,
                              timeout=NODE_TIMEOUT_S, env=os.environ.copy())
    finally:
        _unlink(tmp)
    if done.returncode != 0:
        raise LaneRefused(502, 'dry-run failed', detail=(done.stderr or done.stdout or '').strip()[-400:])
    rows, summary = [], None
    try:
        for line in done.stdout.splitlines():
            if line.strip():
                obj = json.loads(line)
                if isinstance(obj, dict) and 'summary' in obj:
                    summary = obj['summary']
                else:
                    rows.append(obj)
    except ValueError as exc:
        raise LaneRefused(502, f'dry-run output was not JSON lines ({exc})')
    if not isinstance(summary, dict):
        raise LaneRefused(502, 'dry-run printed no summary')
    clean = summary.get('fail') == 0
    record = read_record()
    record[sha] = {'clean': clean, 'at': datetime.now(timezone.utc).isoformat(), 'summary': summary}
    _atomic_write(directory / RECORD_NAME, json.dumps(record, indent=2, sort_keys=True).encode('utf-8'))
    return {'sha256': sha, 'clean': clean, 'summary': summary, 'rows': rows}


def _entries_from_body(body):
    if isinstance(body, dict) and isinstance(body.get('lanes'), list):
        return body['lanes']
    if isinstance(body, list):
        return body
    raise LaneRefused(400, 'send a JSON array of lanes, or {"lanes": [...]}')


def _index_of(entries, key):
    for i, e in enumerate(entries):
        if isinstance(e, dict) and _norm_id(e.get('id')) == key:
            return i
    raise LaneRefused(404, f'no lane with id {key}')


def set_enabled(lane_id, enabled):
    if not isinstance(enabled, bool):
        raise LaneRefused(400, 'send {"enabled": true} or {"enabled": false}')
    key = _norm_id(lane_id)
    if key == host_lane_id():
        raise LaneRefused(403, 'refused: the host lane cannot be changed')
    entries = read_entries()
    idx = _index_of(entries, key)
    candidate = list(entries)
    candidate[idx] = dict(entries[idx], enabled=enabled)
    return apply_change(candidate)


def add_lane(entry):
    if not isinstance(entry, dict):
        raise LaneRefused(400, 'send {"entry": {...lane...}}')
    key = _norm_id(entry.get('id'))
    if not key:
        raise LaneRefused(400, 'the lane needs an id')
    if key == host_lane_id():
        raise LaneRefused(403, 'refused: the host lane cannot be changed')
    entries = read_entries()
    if any(isinstance(e, dict) and _norm_id(e.get('id')) == key for e in entries):
        raise LaneRefused(409, f'a lane with id {key} already exists')
    return apply_change(entries + [entry])


def remove_lane(lane_id):
    key = _norm_id(lane_id)
    if key == host_lane_id():
        raise LaneRefused(403, 'refused: the host lane cannot be changed')
    entries = read_entries()
    idx = _index_of(entries, key)
    return write_lanes(entries[:idx] + entries[idx + 1:])


def _respond(fn):
    try:
        return jsonify(fn()), 200
    except LaneRefused as exc:
        return jsonify(dict(error=exc.message, **exc.extra)), exc.status
    except (OSError, subprocess.SubprocessError) as exc:
        return jsonify({'error': f'could not run the lanes check: {str(exc)[:200]}'}), 500


@lanes_admin_bp.route('/api/lanes/validate', methods=['POST'])
def api_lanes_validate():
    return _respond(lambda: validate_candidate(_entries_from_body(request.get_json(silent=True))))


@lanes_admin_bp.route('/api/lanes/dry-run', methods=['POST'])
def api_lanes_dry_run():
    return _respond(lambda: dry_run_candidate(_entries_from_body(request.get_json(silent=True))))


@lanes_admin_bp.route('/api/lanes', methods=['POST'])
def api_lanes_add():
    body = request.get_json(silent=True)
    entry = body.get('entry') if isinstance(body, dict) else None
    return _respond(lambda: add_lane(entry))


@lanes_admin_bp.route('/api/lanes/<lane_id>/enabled', methods=['POST'])
def api_lane_enabled(lane_id):
    body = request.get_json(silent=True)
    enabled = body.get('enabled') if isinstance(body, dict) else None
    return _respond(lambda: set_enabled(lane_id, enabled))


@lanes_admin_bp.route('/api/lanes/<lane_id>', methods=['DELETE'])
def api_lane_delete(lane_id):
    return _respond(lambda: remove_lane(lane_id))
