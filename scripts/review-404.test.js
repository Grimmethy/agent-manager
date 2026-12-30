'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A review call that answers 'Ollama HTTP 404' (not Ollama's own "model ... not found") means OLLAMA_URL is not a model server (2026-12-19: script lanes
// worker-tuner / worker-uiconf pointed at the GPU broker :7449 and the dashboard :7420). The task must stay in queue/review/ uncounted, and the log must name
// the URL; a 500 and a real missing model still count. (a) pins src/review-call-failure.js; (b) runs the REAL failure chain of scripts/review-runner.sh
// (extracted from the file, from the 404-hold elif to the end of the counter/block branch) in bash against a temp queue -- no runner loop, no model call.
// Run: node --test scripts/review-404.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'src');
const RUNNER = path.join(__dirname, 'review-runner.sh');
const { classifyReviewFailure } = require('../src/review-call-failure.js');

const HTML_404 = '{"succeeded":false,"reason":"Ollama HTTP 404: <!doctype html><html><title>404 Not Found</title></html>"}';
const JSON_404 = '{"succeeded":false,"reason":"Ollama HTTP 404: {\\"description\\":\\"The requested URL was not found on the server. If you entered the URL manually please check your spelling and try again.\\"}"}';
const MODEL_404 = '{"succeeded":false,"reason":"Ollama HTTP 404: {\\"error\\":\\"model \'qwen3:32b\' not found, try pulling it first\\"}"}';
const HTTP_500 = '{"succeeded":false,"reason":"Ollama HTTP 500: {\\"error\\":\\"internal\\"}"}';

test('classifier: an HTML 404 and a JSON 404 from the model URL are held; a model-not-found 404 and a 500 count', () => {
  assert.deepEqual(classifyReviewFailure(HTML_404, 'http://127.0.0.1:7449'), { counts: false, kind: 'url-not-model-server', url: 'http://127.0.0.1:7449' });
  assert.equal(classifyReviewFailure(JSON_404, 'http://127.0.0.1:7420').counts, false);
  assert.equal(classifyReviewFailure(MODEL_404, 'u').counts, true);
  assert.equal(classifyReviewFailure(HTTP_500, 'u').counts, true);
  assert.equal(classifyReviewFailure('', 'u').counts, true);
});

// The runner's failure chain, from the 404-hold elif to the end of the if-chain (just before the idle heartbeat).
function failureChain() {
  const text = fs.readFileSync(RUNNER, 'utf8');
  const start = text.indexOf('    elif hold_note=');
  assert.ok(start > 0, 'review-runner.sh has no 404-hold branch');
  const end = text.indexOf('\n    write_heartbeat_file "$INSTANCE_ID" "idle"', start);
  assert.ok(end > start, 'could not find the end of the review result chain');
  const counter = text.indexOf('rec.reviewFailureCount = (rec.reviewFailureCount || 0) + 1', start);
  assert.ok(counter > start && counter < end, 'the failure counter must come after the 404-hold branch');
  return `if false; then :\n${text.slice(start, end)}\n`;
}

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-404-'));
  const pipe = path.join(root, 'pipe');
  for (const d of ['review', 'blocked', 'pending', 'done']) fs.mkdirSync(path.join(pipe, 'queue', d), { recursive: true });
  const file = path.join(pipe, 'queue', 'review', 't404.json');
  fs.writeFileSync(file, JSON.stringify({ id: 't404', source: 'adhoc', reviewFailureCount: 0, history: [] }, null, 2));
  const chain = failureChain();
  const fire = (reviewResult, url) => {
    const script = `set -u\nreview_result="$REVIEW_RESULT"\n${chain}`;
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8', timeout: 20000,
      env: { ...process.env, REVIEW_RESULT: reviewResult, OLLAMA_URL: url, PACKAGE_SRC_DIR: SRC, QUEUE_DIR: path.join(pipe, 'queue'),
        LOG_FILE: path.join(root, 'runner.log'), INSTANCE_ID: 'reviewer-tuner', task_id: 't404', file },
    });
    return `${r.stdout}\n${r.stderr}`;
  };
  const record = () => {
    const p = ['review', 'blocked'].map((d) => path.join(pipe, 'queue', d, 't404.json')).find((x) => fs.existsSync(x));
    return p ? { state: path.basename(path.dirname(p)), rec: JSON.parse(fs.readFileSync(p, 'utf8')) } : { state: null, rec: null };
  };
  return { fire, record };
}

test('6 review failures with a 404 from the model URL leave the task in review/ with reviewFailureCount 0, and the log names the URL; one 500 then counts 1', { timeout: 30000 }, () => {
  const s = sandbox();
  const url = 'http://127.0.0.1:7449';
  for (let i = 0; i < 6; i++) {
    const out = s.fire(i % 2 ? JSON_404 : HTML_404, url);
    assert.match(out, /review call to http:\/\/127\.0\.0\.1:7449 answered HTTP 404/, out);
    const { state, rec } = s.record();
    assert.equal(state, 'review', `after 404 #${i + 1}: ${out}`);
    assert.equal(rec.reviewFailureCount || 0, 0, `after 404 #${i + 1}`);
  }
  const out = s.fire(HTTP_500, url);
  const { state, rec } = s.record();
  assert.equal(state, 'review', out);
  assert.equal(rec.reviewFailureCount, 1, out);
});

test('a 404 that is Ollama saying the model is not pulled still counts (a real failure)', { timeout: 30000 }, () => {
  const s = sandbox();
  s.fire(MODEL_404, 'http://127.0.0.1:11434');
  assert.equal(s.record().rec.reviewFailureCount, 1);
});
