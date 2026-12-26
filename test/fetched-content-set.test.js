'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const {
  buildContentSet,
  extractCitations,
  findUngrounded,
} = require('../src/lib/fetched-content-set.js');

// Isolate state and block any request to the local model server.
function isolate() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fcs-test-'));
  process.env.HOME = tmp;
  process.env.XDG_STATE_HOME = path.join(tmp, 'state');
  process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const opts = args[0];
    const port = typeof opts === 'object' ? opts.port : args[0];
    const host = typeof opts === 'object' ? opts.host : args[1];
    if (Number(port) === 11434 || host === '127.0.0.1') {
      throw new Error('guard: request to 127.0.0.1:11434 blocked in test');
    }
    return realConnect.apply(this, args);
  };
  return () => { net.Socket.prototype.connect = realConnect; };
}

test('a cited path present in fetched content is grounded', () => {
  const restore = isolate();
  try {
    const set = buildContentSet([{ path: 'src/lib/cited-path-grounding.js' }]);
    const cites = extractCitations('See `src/lib/cited-path-grounding.js:7`.');
    assert.deepStrictEqual(findUngrounded(cites, set), []);
  } finally {
    restore();
  }
});

test('an absent path whose final segment is also absent is ungrounded', () => {
  const restore = isolate();
  try {
    const set = buildContentSet(['src/other/unrelated.js']);
    const cites = extractCitations('Edit `src/lib/missing-module.js`.');
    assert.deepStrictEqual(findUngrounded(cites, set), ['src/lib/missing-module.js']);
  } finally {
    restore();
  }
});

test('the same content object never reports a present path as missing', () => {
  const restore = isolate();
  try {
    const fetched = ['src/a/shared.js', 'src/b/other.md'];
    const content = buildContentSet(fetched);
    for (const p of fetched) {
      assert.deepStrictEqual(findUngrounded([p], content), [], `reported ${p} as missing`);
    }
  } finally {
    restore();
  }
});
