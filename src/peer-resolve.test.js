'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for src/peer-resolve.js against a fixture /proc tree in a temp directory. Nothing here reads the real /proc.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePeer, CMD_MAX } = require('./peer-resolve.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'peer-resolve-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'net'));
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  fs.writeFileSync(path.join(root, 'net', 'tcp'), header + '\n');
  // client 127.0.0.1:50000 -> proxy 127.0.0.1:11436 (0xC350 and 0x2CAC), socket inode 777777, in the tcp6 table
  fs.writeFileSync(path.join(root, 'net', 'tcp6'), header + '\n' +
    '   0: 00000000000000000000000001000000:C350 00000000000000000000000001000000:2CAC 01 00000000:00000000 00:00000000 00000000  1000        0 777777 1 0000 100 0 0 10 0\n');
  fs.mkdirSync(path.join(root, '4242', 'fd'), { recursive: true });
  fs.symlinkSync('socket:[777777]', path.join(root, '4242', 'fd', '3'));
  fs.writeFileSync(path.join(root, '4242', 'cmdline'), 'node\0/x/ollama-proxy.js\0');
  fs.writeFileSync(path.join(root, '4242', 'stat'), '4242 (my node) S 4000 4242 4242 0 -1\n');
  fs.mkdirSync(path.join(root, '4000'));
  fs.writeFileSync(path.join(root, '4000', 'cmdline'), 'bash\0');
  return root;
}

test('resolves the calling pid, its command and its parent command from a fixture /proc', { timeout: 5000 }, async (t) => {
  const root = fixture(t);
  const got = await resolvePeer({ clientPort: 50000, proxyPort: 11436 }, { procRoot: root });
  assert.deepStrictEqual(got, { peerPid: 4242, peerCmd: 'node /x/ollama-proxy.js', parentCmd: 'bash' });
});

test('no socket row, or a missing procRoot, gives resolveError and never throws', { timeout: 5000 }, async (t) => {
  const root = fixture(t);
  assert.deepStrictEqual(await resolvePeer({ clientPort: 1, proxyPort: 11436 }, { procRoot: root }), { peerPid: null, resolveError: 'no-socket-row' });
  assert.deepStrictEqual(await resolvePeer({ clientPort: 50000, proxyPort: 11436 }, { procRoot: path.join(root, 'missing') }), { peerPid: null, resolveError: 'no-socket-row' });
});

test('peerCmd is truncated to CMD_MAX characters', { timeout: 5000 }, async (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, '4242', 'cmdline'), 'x'.repeat(500) + '\0');
  const got = await resolvePeer({ clientPort: 50000, proxyPort: 11436 }, { procRoot: root });
  assert.strictEqual(got.peerCmd.length, CMD_MAX);
});
