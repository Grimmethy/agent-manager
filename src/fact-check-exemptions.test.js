'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ex = require('./fact-check-exemptions.js');
const { checkGroundedValues } = require('./fact-checker.js');

const SOURCE = 'The task: add a health probe and a file helper. Nothing here names an address or a constant.';
const brief = (flags) => flags.map((f) => ({ type: f.type, detail: f.detail }));

test('isTemplateHostUrl: a URL whose host is a format placeholder, in each language shape, with or without the closing brace', () => {
  for (const u of ['http://${up.host', 'http://${up.host}/api', 'http://{host}:{port}/health', 'http://{host', 'http://%s:%d/x', 'http://%s', 'http://$OLLAMA_HOST:11434/api/tags', 'https://${base}']) {
    assert.equal(ex.isTemplateHostUrl(u), true, u);
  }
  for (const u of ['https://invented-service.io/api/{id}', 'http://real.host/%s', 'https://api.vendor.com/${path}', 'http://10.0.0.5:{port}', 'ftp://{host}', '', null, 'http://']) {
    assert.equal(ex.isTemplateHostUrl(u), false, String(u));
  }
});

test('isLoopbackUrl: only this machine\'s own loopback names; private and public hosts are not exempt', () => {
  for (const u of ['http://127.0.0.1:11434', 'http://127.0.0.1:{port', 'http://localhost:7420/api/x', 'http://LOCALHOST', 'http://[::1]:8080/', 'http://0.0.0.0:9', 'http://127.8.9.10', 'http://user@127.0.0.1:1/x']) {
    assert.equal(ex.isLoopbackUrl(u), true, u);
  }
  for (const u of ['http://10.231.4.9:7450', 'http://100.96.112.99:7450', 'http://192.168.1.5', 'http://127.0.0.1.evil.com/x', 'http://localhost.evil.com', 'http://notlocalhost', 'http://[2001:db8::1', 'https://ntfy.sh', 'http://1127.0.0.1', '']) {
    assert.equal(ex.isLoopbackUrl(u), false, u);
  }
  assert.equal(ex.hostOf('http://a.b:80/c?d'), 'a.b');
  assert.equal(ex.hostOf('http://[::1]:80/'), '[::1]');
  assert.equal(ex.hostOf('nothing'), null);
});

test('extractStdlibConstants: names attributed to a standard-library module on an added line, and names in a from-import', () => {
  const diff = [
    '+++ b/x.py',
    '+    f.seek(0, os.SEEK_END)',
    '+    if os.access(p, os.X_OK) and mode & stat.S_IXUSR:',
    '+from fcntl import LOCK_EX, LOCK_NB',
    '+const fd = fs.openSync(p, fs.constants.O_RDONLY | constants.O_NOFOLLOW);',
    '+    row = rec["FCV_CUR"]',
    '+    y = pos.FAKE_ATTR + myos.OTHER_ONE + gis.MAIL_ADDR1',
    '-    old = os.REMOVED_ONE',
    '     ctx = os.CONTEXT_ONLY',
    '+from mylib import NOT_STD',
  ].join('\n');
  assert.deepEqual([...ex.extractStdlibConstants(diff)].sort(), ['LOCK_EX', 'LOCK_NB', 'O_NOFOLLOW', 'O_RDONLY', 'SEEK_END', 'S_IXUSR', 'X_OK']);
  assert.deepEqual([...ex.extractStdlibConstants('')], []);
  assert.deepEqual([...ex.extractStdlibConstants(null)], []);
});

test('the gate: the two blocked shapes pass (2026-10-31 f-string health address and stdlib constants; 2026-11-29 template literal upstream address)', () => {
  const draft = [
    'diff --git a/src/probe.py b/src/probe.py',
    '--- a/src/probe.py',
    '+++ b/src/probe.py',
    '@@ -1,2 +1,8 @@',
    '+    url = f"http://127.0.0.1:{port}/health"',
    '+    f.seek(0, os.SEEK_END)',
    '+    ok = os.access(path, os.X_OK) and (mode & stat.S_IXUSR)',
    'diff --git a/src/proxy.js b/src/proxy.js',
    '--- a/src/proxy.js',
    '+++ b/src/proxy.js',
    '@@ -1,2 +1,3 @@',
    '+  return { upstream: `http://${up.host}`, fallback: "http://localhost:11434" };',
  ].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draft, SOURCE)), []);
});

test('the gate still flags an invented external URL, an invented private address, an external host with a placeholder path, and an invented ALLCAPS field', () => {
  const draft = [
    'diff --git a/src/a.py b/src/a.py',
    '--- a/src/a.py',
    '+++ b/src/a.py',
    '@@ -1,2 +1,6 @@',
    '+    r = get("https://totally-invented-service.io/api")',
    '+    s = get("http://10.231.4.9:7450")',
    '+    t = get(f"https://made-up-vendor.io/items/{item_id}")',
    '+    owner = row["FCV_CUR"] or row.MAIL_ADDR1',
    '+    z = widget.NOT_A_STDLIB_NAME',
  ].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draft, SOURCE)).sort((a, b) => a.detail.localeCompare(b.detail)), [
    { type: 'ungrounded-field', detail: 'FCV_CUR' },
    { type: 'ungrounded-url', detail: 'https://made-up-vendor.io/items/{item_id' },
    { type: 'ungrounded-field', detail: 'MAIL_ADDR1' },
    { type: 'ungrounded-field', detail: 'NOT_A_STDLIB_NAME' },
    { type: 'ungrounded-url', detail: 'http://10.231.4.9:7450' },
    { type: 'ungrounded-url', detail: 'https://totally-invented-service.io/api' },
  ].sort((a, b) => a.detail.localeCompare(b.detail)));
});

test('the gate: a stdlib-attributed name does not excuse the same module prefix on an invented field elsewhere, and a bare stdlib-looking name is still checked', () => {
  const draft = ['diff --git a/src/a.py b/src/a.py', '--- a/src/a.py', '+++ b/src/a.py', '@@ -1 +1,3 @@', '+    a = os.SEEK_END', '+    b = SEEK_CUR_INVENTED', '+    c = rec["OS_SEEK_END"]'].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draft, SOURCE)).map((f) => f.detail).sort(), ['OS_SEEK_END', 'SEEK_CUR_INVENTED']);
});
