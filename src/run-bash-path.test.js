'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// runBashTool must hand the sandboxed shell an explicit PATH (bash does not export its default one) and must not leak
// the parent's secrets into it, and a system Rust toolchain must be usable there. Run: node --test src/run-bash-path.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { runBashTool, rustToolchainBin, sandboxShellEnv } = require('./local-tool-fs-tools.js');

let hasBwrap = false;
try { execFileSync('which', ['bwrap'], { stdio: 'pipe' }); hasBwrap = true; } catch (e) { /* skip below */ }

// A folder runBashTool can work in. The sandbox mounts its own /dev over the host's, so a folder under /dev (TMPDIR in /dev/shm) is not
// there inside it: use /tmp in that case.
function sandboxableDir(prefix) {
  const tmp = fs.realpathSync(os.tmpdir());
  return fs.mkdtempSync(path.join(tmp.startsWith('/dev/') ? '/tmp' : tmp, prefix));
}

function bash(command) {
  const dir = sandboxableDir('run-bash-path-');
  return runBashTool([dir], { command, readOnly: false });
}

test('runBashTool gives the sandboxed shell an explicit PATH that includes /usr/bin', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const r = bash('node -e "console.log(process.env.PATH)"');
  assert.match(r.stdout || '', /\/usr\/bin/, `stdout was: ${r.stdout} stderr: ${r.stderr}`);
});

test('runBashTool does not leak ANTHROPIC/CLAUDE/OPENAI variables into the sandbox', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'dummy-test-value';
  try {
    // grep -c exits 1 when the count is 0, so the exit code is not checked; only the printed count is.
    const r = bash('env | grep -c -E "^(ANTHROPIC|CLAUDE|OPENAI)"');
    assert.equal(String(r.stdout || '').trim(), '0', `stdout was: ${r.stdout} stderr: ${r.stderr}`);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
  }
});

// Looked up here, not through rustToolchainBin: a broken lookup must fail the test below, not skip it.
function hostHasCargo() {
  try {
    return fs.existsSync('/usr/bin/gcc') && fs.readdirSync('/usr/lib').some((n) => /^rust-\d+\.\d+$/.test(n) && fs.existsSync(path.join('/usr/lib', n, 'bin', 'cargo')));
  } catch (e) { return false; }
}

test('runBashTool runs cargo test --offline on a dependency-free crate', { skip: (!hasBwrap && 'bwrap not installed on this host') || (!hostHasCargo() && 'no /usr/lib/rust-*/bin/cargo and gcc on this host') }, () => {
  const dir = sandboxableDir('run-bash-cargo-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n');
  fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), 'pub fn two() -> u8 { 2 }\n#[test]\nfn two_is_two() { assert_eq!(two(), 2); }\n');
  const r = runBashTool([dir], { command: 'cargo test --offline 2>&1', readOnly: false });
  assert.equal(r.exitCode, 0, `stdout was: ${r.stdout} stderr: ${r.stderr}`);
  assert.match(r.stdout, /test two_is_two \.\.\. ok/);
});

function fakeLib(toolchains) {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'run-bash-rustlib-'));
  for (const [name, tools] of Object.entries(toolchains)) {
    fs.mkdirSync(path.join(lib, name, 'bin'), { recursive: true });
    for (const tool of tools) fs.writeFileSync(path.join(lib, name, 'bin', tool), '');
  }
  return lib;
}

test('rustToolchainBin picks the newest complete toolchain by version number', () => {
  const both = ['cargo', 'rustc'];
  const lib = fakeLib({ 'rust-1.9': both, 'rust-1.100': both, 'rust-1.91': both, 'rust-2.0': ['cargo'], 'rust-3.0': ['rustc'], 'rust-src-9.9': both });
  assert.equal(rustToolchainBin(lib), path.join(lib, 'rust-1.100', 'bin'));
});

test('sandboxShellEnv adds the toolchain and linker only when a toolchain exists', () => {
  const none = sandboxShellEnv(path.join(os.tmpdir(), 'no-such-lib-dir'));
  assert.deepEqual(none, { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' });
  const lib = fakeLib({ 'rust-1.91': ['cargo', 'rustc'] });
  const env = sandboxShellEnv(lib);
  assert.equal(env.PATH, `/usr/local/bin:/usr/bin:/bin:${path.join(lib, 'rust-1.91', 'bin')}`);
  if (process.arch === 'x64') assert.equal(env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER, 'gcc');
});
