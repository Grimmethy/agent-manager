'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { writeHolder, readHolder, probeHolderEndpoint, holderPath } = require('./endpoint-lock-holder.js');

// Get a localhost port that refuses connections: listen on port 0, read the port, close the listener.
function refusedPort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

test('a refused connection marks the holder stale and keeps the record', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-wire-'));
  try {
    const lockPath = path.join(dir, 'lock');
    writeHolder(lockPath, { lane: 'worker-a', task: 'T1', since: 'x', endpointKey: 'k' });
    const port = await refusedPort();
    const result = await probeHolderEndpoint(lockPath, `http://127.0.0.1:${port}/`, 2000);
    assert.equal(result.refused, true);
    const rec = readHolder(lockPath);
    assert.equal(rec.stale, true);
    assert.equal(fs.existsSync(holderPath(lockPath)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
