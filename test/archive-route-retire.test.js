'use strict';
// Route tests for the state-named archive path in python/dashboard/routes/task.py (api_task_archive).
// The Flask test client runs in a Python child process; this file only builds the fixture, runs the harness and asserts on its JSON.
// The fixture lives in a temp directory, so the real queue is never touched. No timers and no polling.

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const DASH = path.join(REPO, 'python', 'dashboard');
const VENV_PY = path.join(REPO, '.venv', 'bin', 'python');
const PY = fs.existsSync(VENV_PY) ? VENV_PY : 'python3';

const HARNESS = [
  'import json, sys',
  'from pathlib import Path',
  'from tempfile import TemporaryDirectory',
  'from unittest import mock',
  'sys.path.insert(0, sys.argv[1])',
  'import app',
  '',
  'def run(body):',
  '    with TemporaryDirectory() as tmp:',
  '        q = Path(tmp) / "queue"',
  '        for d in ["pending", "drafting/lane-a", "done/_archived_no_action"]:',
  '            (q / d).mkdir(parents=True, exist_ok=True)',
  '        task = {"id": "t1", "status": "pending", "history": []}',
  '        (q / "pending" / "t1.json").write_text(json.dumps(task))',
  '        (q / "drafting" / "lane-a" / "t1.json").write_text(json.dumps(task))',
  '        with mock.patch.object(app, "queue_dir", return_value=q):',
  '            resp = app.app.test_client().post("/api/task/pending/t1/archive", json=body)',
  '        payload = resp.get_json(silent=True)',
  '        return {',
  '            "status": resp.status_code,',
  '            "body": payload if payload is not None else resp.get_data(as_text=True),',
  '            "queueCopyLeft": (q / "pending" / "t1.json").exists(),',
  '            "draftingCopyLeft": (q / "drafting" / "lane-a" / "t1.json").exists(),',
  '        }',
  '',
  'def run_lanes(body):',
  '    with TemporaryDirectory() as tmp:',
  '        q = Path(tmp) / "queue"',
  '        for d in ["drafting/lane-a", "drafting/lane-b", "done/_archived_no_action"]:',
  '            (q / d).mkdir(parents=True, exist_ok=True)',
  '        task = {"id": "t1", "status": "drafting", "history": []}',
  '        (q / "drafting" / "lane-a" / "t1.json").write_text(json.dumps(task))',
  '        (q / "drafting" / "lane-b" / "t1.json").write_text(json.dumps(task))',
  '        (Path(tmp) / "instances").mkdir(exist_ok=True)',
  '        for ln in ["lane-a", "lane-b"]:',
  '            (Path(tmp) / "instances" / f"{ln}.json").write_text(json.dumps({"instanceId": ln, "status": "idle", "currentTaskId": None}))',
  '        with mock.patch.object(app, "queue_dir", return_value=q):',
  '            resp = app.app.test_client().post("/api/task/drafting/t1/archive", json=body)',
  '        payload = resp.get_json(silent=True)',
  '        return {',
  '            "status": resp.status_code,',
  '            "body": payload if payload is not None else resp.get_data(as_text=True),',
  '            "laneACopyLeft": (q / "drafting" / "lane-a" / "t1.json").exists(),',
  '            "laneBCopyLeft": (q / "drafting" / "lane-b" / "t1.json").exists(),',
  '        }',
  '',
  'def run_stub(stdout, returncode=0, raise_timeout=False):',
  '    import subprocess',
  '    from subprocess import CompletedProcess',
  '    with TemporaryDirectory() as tmp:',
  '        q = Path(tmp) / "queue"',
  '        for d in ["pending", "done/_archived_no_action"]:',
  '            (q / d).mkdir(parents=True, exist_ok=True)',
  '        (q / "pending" / "t1.json").write_text(json.dumps({"id": "t1", "status": "pending", "history": []}))',
  '        if raise_timeout:',
  '            fake = mock.Mock(side_effect=subprocess.TimeoutExpired(cmd="node", timeout=30))',
  '        else:',
  '            fake = mock.Mock(return_value=CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr="boom"))',
  '        with mock.patch.object(app, "queue_dir", return_value=q), mock.patch("subprocess.run", fake):',
  '            resp = app.app.test_client().post("/api/task/pending/t1/archive", json={"copyState": "pending"})',
  '        payload = resp.get_json(silent=True)',
  '        return {"status": resp.status_code, "body": payload if payload is not None else resp.get_data(as_text=True), "queueCopyLeft": (q / "pending" / "t1.json").exists()}',
  '',
  'print(json.dumps({"named": run({"copyState": "pending"}), "noState": run({}), "sameStateLanes": run_lanes({"copyState": "drafting", "copyLane": "lane-a"}), "skipped": run_stub(json.dumps({"action": "skipped", "reason": "is-kept", "archivePath": None})), "timeout": run_stub("", raise_timeout=True), "nonZero": run_stub("", returncode=1), "badOutput": run_stub("not json")}))',
  '',
].join('\n');

function runHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-route-retire-'));
  const script = path.join(dir, 'harness.py');
  fs.writeFileSync(script, HARNESS);
  try {
    const r = spawnSync(PY, [script, DASH], { cwd: REPO, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.strictEqual(r.status, 0, `harness exited ${r.status}: ${r.stderr}`);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const out = runHarness();

test('state-named archive retires the named queue copy and returns 200 with the drafting copy still live', () => {
  assert.strictEqual(out.named.status, 200, JSON.stringify(out.named));
  assert.strictEqual(out.named.queueCopyLeft, false, 'the named queue copy must be retired');
  assert.strictEqual(out.named.draftingCopyLeft, true, 'the drafting copy must not be touched');
  assert.strictEqual(out.named.body.remaining.state, 'drafting', JSON.stringify(out.named.body));
});

test('no-state archive with two live copies answers 409 TaskLookupConflict and moves no file', () => {
  assert.strictEqual(out.noState.status, 409, JSON.stringify(out.noState));
  assert.match(String(out.noState.body.error), /exists in more than one active location/, JSON.stringify(out.noState.body));
  assert.strictEqual(out.noState.queueCopyLeft, true, 'no file may move on a 409');
  assert.strictEqual(out.noState.draftingCopyLeft, true, 'no file may move on a 409');
});

test('two same-state copies in different lanes: naming lane-a retires only lane-a and lane-b stays live', () => {
  assert.strictEqual(out.sameStateLanes.status, 200, JSON.stringify(out.sameStateLanes));
  assert.strictEqual(out.sameStateLanes.laneACopyLeft, false, 'the named lane-a copy must be retired');
  assert.strictEqual(out.sameStateLanes.laneBCopyLeft, true, 'the other lane-b copy must stay live');
  assert.strictEqual(out.sameStateLanes.body.retiredCopy.lane, 'lane-a', JSON.stringify(out.sameStateLanes.body));
});

test('a skipped CLI answer returns 409 and never 200, and moves no file', () => {
  assert.strictEqual(out.skipped.status, 409, JSON.stringify(out.skipped));
  assert.notStrictEqual(out.skipped.status, 200);
  assert.strictEqual(out.skipped.queueCopyLeft, true, 'no file may move on a skip');
  assert.match(String(out.skipped.body.error), /not retired: is-kept/, JSON.stringify(out.skipped.body));
});

test('a CLI timeout returns an error and never 200', () => {
  assert.strictEqual(out.timeout.status, 500, JSON.stringify(out.timeout));
  assert.notStrictEqual(out.timeout.status, 200);
  assert.strictEqual(out.timeout.queueCopyLeft, true, 'no file may move on a timeout');
});

test('a CLI non-zero exit returns an error and never 200', () => {
  assert.strictEqual(out.nonZero.status, 500, JSON.stringify(out.nonZero));
  assert.notStrictEqual(out.nonZero.status, 200);
});

test('unparseable CLI output returns an error and never 200', () => {
  assert.strictEqual(out.badOutput.status, 500, JSON.stringify(out.badOutput));
  assert.notStrictEqual(out.badOutput.status, 200);
});
