'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sampler = require('./local-cpu-sampler.js');

// Fields after the ')' of /proc/<pid>/stat: state(3) ... utime(14)=index 11,
// stime(15)=index 12, num_threads(20)=index 17.
function statLine(pid, comm, utime, stime, threads) {
  return `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 ${threads} 0 100 0 0`;
}

let tmpRoot;
before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-sampler-test-'));
});
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  sampler.resetPidCacheForTests();
});

function freshRoot(name) {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function writeProcess(root, pid, comm, line) {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'comm'), `${comm}\n`);
  fs.writeFileSync(path.join(dir, 'stat'), `${line}\n`);
}

function captureConsoleError(fn) {
  const calls = [];
  const orig = console.error;
  console.error = (...args) => calls.push(args.join(' '));
  try {
    return { result: fn(), calls };
  } finally {
    console.error = orig;
  }
}

function withEnv(value, fn) {
  const prev = process.env.LOCAL_MODEL_CPU_LOG;
  if (value === undefined) delete process.env.LOCAL_MODEL_CPU_LOG;
  else process.env.LOCAL_MODEL_CPU_LOG = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.LOCAL_MODEL_CPU_LOG;
    else process.env.LOCAL_MODEL_CPU_LOG = prev;
  }
}

const NULL_RECORD = { pid: null, cpuSeconds: null, threads: null, evalCount: null, promptEvalCount: null };

test('parseStatLine sums utime and stime when the command name has spaces and a closing paren', () => {
  const line = statLine(7, 'my (odd) name', 250, 50, 7);
  assert.equal(sampler.parseStatLine(line), 300);
});

test('parseStatLine returns null for a line with no parentheses or too few fields', () => {
  assert.equal(sampler.parseStatLine('7 llama S 1'), null);
  assert.equal(sampler.parseStatLine('7 (x) S 1 2'), null);
});

test('parseThreads reads num_threads and returns null for a short line', () => {
  assert.equal(sampler.parseThreads(statLine(7, 'llama-server', 250, 50, 9)), 9);
  assert.equal(sampler.parseThreads('7 (x) S 1 2'), null);
});

test('ticksToSeconds divides by CLK_TCK', () => {
  assert.equal(sampler.ticksToSeconds(250, 100), 2.5);
  assert.equal(sampler.ticksToSeconds(300, 100), 3);
});

test('getClkTck falls back to 100 when getconf is unavailable', () => {
  const failing = () => {
    throw new Error('ENOENT getconf');
  };
  assert.equal(sampler.getClkTck({ exec: failing }), 100);
});

test('getClkTck rejects a zero or negative CLK_TCK and falls back to 100', () => {
  assert.equal(sampler.getClkTck({ exec: () => '0\n' }), 100);
  assert.equal(sampler.getClkTck({ exec: () => '-4\n' }), 100);
});

test('parseStatLine returns null when the closing paren has no opening paren before it', () => {
  // a ')' with no '(' at all
  assert.equal(sampler.parseStatLine('7 x) S 1 1 1 0 -1 0 0 0 0 0 250 50 0 0 20 0 7 0 100 0 0'), null);
  // the only ')' comes before the only '('
  assert.equal(sampler.parseStatLine('7 ) x ( S 1 1 1 0 -1 0 0 0 0 0 250 50 0 0 20 0 7 0 100 0 0'), null);
});

test('parseStatLine returns null when only one of utime or stime is not an integer', () => {
  assert.equal(sampler.parseStatLine(statLine(7, 'llama-server', 'abc', 50, 7)), null);
  assert.equal(sampler.parseStatLine(statLine(7, 'llama-server', 250, 'abc', 7)), null);
});

test('findLlamaPid finds the llama-server pid and ignores non-numeric entries', () => {
  const root = freshRoot('find');
  writeProcess(root, 11, 'bash', statLine(11, 'bash', 1, 1, 1));
  writeProcess(root, 22, 'llama-server', statLine(22, 'llama-server', 1, 1, 1));
  fs.mkdirSync(path.join(root, 'self'));
  assert.equal(sampler.findLlamaPid(root), 22);
});

test('findLlamaPid returns null when no llama-server is present', () => {
  const root = freshRoot('empty');
  writeProcess(root, 11, 'bash', statLine(11, 'bash', 1, 1, 1));
  assert.equal(sampler.findLlamaPid(root), null);
});

test('findLlamaPid caches the pid per procRoot', () => {
  const root = freshRoot('cached');
  writeProcess(root, 33, 'llama-server', statLine(33, 'llama-server', 1, 1, 1));
  assert.equal(sampler.findLlamaPid(root), 33);
  fs.rmSync(path.join(root, '33'), { recursive: true, force: true });
  assert.equal(sampler.findLlamaPid(root), 33);
});

test('start and end hooks produce cpuSeconds, threads and token counts from a fake procRoot', () => {
  const root = freshRoot('flow');
  writeProcess(root, 42, 'llama-server', statLine(42, 'llama-server', 100, 200, 4));
  const rec = withEnv('1', () => {
    const { result, calls } = captureConsoleError(() => {
      const sample = sampler.startCallSample({ procRoot: root, clkTck: 100 });
      // the model call runs: utime+stime grows from 300 to 700 ticks, threads 4 -> 9
      writeProcess(root, 42, 'llama-server', statLine(42, 'llama-server', 400, 300, 9));
      return sampler.endCallSample({ eval_count: 12, prompt_eval_count: 34 }, sample);
    });
    assert.equal(calls.length, 0);
    return result;
  });
  assert.deepEqual(rec, { pid: 42, cpuSeconds: 4, threads: 9, evalCount: 12, promptEvalCount: 34 });
});

test('with LOCAL_MODEL_CPU_LOG unset, both hooks are no-ops: no reads, no console output', () => {
  const { result, calls } = withEnv(undefined, () =>
    captureConsoleError(() => {
      const sample = sampler.startCallSample({ procRoot: path.join(tmpRoot, 'does-not-exist') });
      const rec = sampler.endCallSample({ eval_count: 1, prompt_eval_count: 2 }, sample);
      return { sample, rec };
    }),
  );
  assert.equal(result.sample, null);
  assert.equal(result.rec, null);
  assert.equal(calls.length, 0);
});

test('a missing pid reports one console.error line and gives a null-field record', () => {
  const root = freshRoot('nopid');
  writeProcess(root, 11, 'bash', statLine(11, 'bash', 1, 1, 1));
  const { result, calls } = withEnv('1', () =>
    captureConsoleError(() => {
      const sample = sampler.startCallSample({ procRoot: root, clkTck: 100 });
      return sampler.endCallSample({ eval_count: 1, prompt_eval_count: 2 }, sample);
    }),
  );
  assert.deepEqual(result, NULL_RECORD);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /start failed/);
});

test('an unreadable procRoot reports one console.error line and gives a null-field record', () => {
  const { result, calls } = withEnv('1', () =>
    captureConsoleError(() => {
      const sample = sampler.startCallSample({ procRoot: path.join(tmpRoot, 'does-not-exist') });
      return sampler.endCallSample({ eval_count: 1, prompt_eval_count: 2 }, sample);
    }),
  );
  assert.deepEqual(result, NULL_RECORD);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /start failed/);
});
