'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for scripts/install-searxng.sh.
//
// Validates the installer's output structure, --dry-run behavior, pinned
// commit reference, and systemd unit correctness. All checks run against
// the shell script source and its dry-run output -- no network, no real
// SearXNG install.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'install-searxng.sh');
const REPO_ROOT = path.resolve(__dirname, '..');

// --- Helpers ---

const scriptTmpDirs = new Set();
process.on('exit', () => { for (const d of scriptTmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// runInstaller runs the install script with the given args and returns
// { stdout, stderr, status, settingsPath, servicePath }.
// In dry-run mode the script creates two temp dirs; we find them by
// parsing the "wrote" lines from stdout.
function runInstaller(...args) {
  const homeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'searxng-home-'));
  try {
    const result = execFileSync('bash', [SCRIPT, ...args], {
      cwd: REPO_ROOT,
      timeout: 10_000,
      env: { ...process.env, HOME: homeTmp },
    });
    return parseInstallerOutput(result.toString('utf8'), homeTmp);
  } catch (e) {
    return parseInstallerOutput(
      (e.stdout || Buffer.from('')).toString('utf8'),
      homeTmp,
      e.status || 1
    );
  }
}

function parseInstallerOutput(stdout, homeTmp, status = 0) {
  const settingsPath = findFile(stdout, /wrote\s+(.+settings\.yml)/, 1);
  const servicePath = findFile(stdout, /wrote\s+(.+searxng\.service)/, 1);
  // The script's dry run makes its own mktemp folders (the folders those paths sit in); remove them when the file ends.
  for (const p of [settingsPath, servicePath]) {
    if (!p) continue;
    const rel = path.relative(os.tmpdir(), p);
    if (!rel.startsWith('..')) scriptTmpDirs.add(path.join(os.tmpdir(), rel.split(path.sep)[0]));
  }
  return { stdout, settingsPath, servicePath, status };
}

function findFile(stdout, regex, group) {
  const match = stdout.match(regex);
  return match ? match[group] : null;
}

// --- Tests ---

describe('install-searxng.sh', () => {
  test('creates settings.yml with real SearXNG config keys', () => {
    const { stdout, settingsPath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*settings\.yml/);
    assert.ok(settingsPath, 'settings path should be reported in stdout');
    const settings = fs.readFileSync(settingsPath, 'utf8');
    // Real SearXNG config keys from upstream searxng/settings.yml.default
    assert.match(settings, /search:/);
    assert.match(settings, /formats:/);
    assert.match(settings, /- json/);
    assert.match(settings, /- html/);
    assert.match(settings, /server:/);
    assert.match(settings, /bind_address:/);
    assert.match(settings, /port:/);
    assert.match(settings, /secret_key:/);
  });

  test('settings.yml binds to 127.0.0.1', () => {
    const { stdout, settingsPath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*settings\.yml/);
    const settings = fs.readFileSync(settingsPath, 'utf8');
    assert.match(settings, /bind_address: "127\.0\.0\.1"/);
  });

  test('settings.yml enables JSON output format', () => {
    const { stdout, settingsPath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*settings\.yml/);
    const settings = fs.readFileSync(settingsPath, 'utf8');
    assert.match(settings, /- json/);
  });

  test('settings.yml uses port 8080 (matches searxng-client.js default)', () => {
    const { stdout, settingsPath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*settings\.yml/);
    const settings = fs.readFileSync(settingsPath, 'utf8');
    assert.match(settings, /port: 8080/);
  });

  test('creates systemd user service file', () => {
    const { stdout, servicePath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*searxng\.service/);
    assert.ok(servicePath, 'service path should be reported in stdout');
    const service = fs.readFileSync(servicePath, 'utf8');
    assert.match(service, /\[Unit\]/);
    assert.match(service, /\[Service\]/);
    assert.match(service, /\[Install\]/);
    assert.match(service, /Description=/);
    assert.match(service, /ExecStart=/);
    assert.match(service, /WantedBy=default\.target/);
  });

  test('service file references Python venv path', () => {
    const { stdout, servicePath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*searxng\.service/);
    const service = fs.readFileSync(servicePath, 'utf8');
    // In dry-run the venv path is a temp dir; just check it references a python binary
    assert.match(service, /bin\/python/);
    assert.match(service, /searxng\/settings\.yml/);
  });

  test('service file uses SEARXNG_SETTINGS_PATH environment variable', () => {
    const { stdout, servicePath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*searxng\.service/);
    const service = fs.readFileSync(servicePath, 'utf8');
    assert.match(service, /SEARXNG_SETTINGS_PATH=/);
  });

  test('pinned commit 41017942909eb759cf3f0ed820d7b8001582ef0a is referenced in script', () => {
    const pinnedCommit = '41017942909eb759cf3f0ed820d7b8001582ef0a';
    const scriptContent = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(
      scriptContent.includes(pinnedCommit),
      `install script must reference pinned commit ${pinnedCommit}`
    );
  });

  test('pinned commit is recorded in docs/agents/searxng-setup.md', () => {
    const pinnedCommit = '41017942909eb759cf3f0ed820d7b8001582ef0a';
    const docsPath = path.resolve(REPO_ROOT, 'docs', 'agents', 'searxng-setup.md');
    const docsContent = fs.readFileSync(docsPath, 'utf8');
    assert.ok(
      docsContent.includes(pinnedCommit),
      `docs must record pinned commit ${pinnedCommit}`
    );
  });

  test('service file is valid systemd unit syntax', () => {
    const { stdout, servicePath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*searxng\.service/);
    const service = fs.readFileSync(servicePath, 'utf8');

    // Must have all three required sections
    assert.ok(service.includes('[Unit]'), 'missing [Unit] section');
    assert.ok(service.includes('[Service]'), 'missing [Service] section');
    assert.ok(service.includes('[Install]'), 'missing [Install] section');

    // Must have Description, ExecStart, WantedBy
    assert.ok(service.includes('Description='), 'missing Description');
    assert.ok(service.includes('ExecStart='), 'missing ExecStart');
    assert.ok(service.includes('WantedBy='), 'missing WantedBy');

    // Section headers must appear in order
    const unitIdx = service.indexOf('[Unit]');
    const serviceIdx = service.indexOf('[Service]');
    const installIdx = service.indexOf('[Install]');
    assert.ok(unitIdx < serviceIdx, '[Unit] must come before [Service]');
    assert.ok(serviceIdx < installIdx, '[Service] must come before [Install]');
  });

  test('service file has no hardcoded credentials', () => {
    const { stdout, servicePath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*searxng\.service/);
    const service = fs.readFileSync(servicePath, 'utf8');
    // Must not contain any password/token/key literals
    assert.doesNotMatch(service, /password\s*=/i);
    assert.doesNotMatch(service, /token\s*=/i);
    assert.doesNotMatch(service, /api_key\s*=/i);
  });

  test('settings.yml has no hardcoded credentials', () => {
    const { stdout, settingsPath } = runInstaller('--dry-run');
    assert.match(stdout, /wrote.*settings\.yml/);
    const settings = fs.readFileSync(settingsPath, 'utf8');
    // secret_key is empty (generated by script), not a real credential
    assert.match(settings, /secret_key: ""/);
  });

  test('--dry-run output includes systemctl commands to run', () => {
    const { stdout } = runInstaller('--dry-run');
    assert.match(stdout, /systemctl --user daemon-reload/);
    assert.match(stdout, /systemctl --user enable searxng\.service/);
    assert.match(stdout, /systemctl --user start searxng\.service/);
  });

  test('script exits non-zero on bad args', () => {
    const result = runInstaller('extra', 'args', 'here');
    assert.notEqual(result.status, 0, 'should exit non-zero on bad args');
  });

  test('searxng.service file in repo root has correct structure', () => {
    const servicePath = path.resolve(REPO_ROOT, 'searxng.service');
    assert.ok(fs.existsSync(servicePath), 'searxng.service must exist at repo root');
    const service = fs.readFileSync(servicePath, 'utf8');
    assert.ok(service.includes('[Unit]'));
    assert.ok(service.includes('[Service]'));
    assert.ok(service.includes('[Install]'));
    assert.ok(service.includes('ExecStart='));
    assert.ok(service.includes('WantedBy=default.target'));
    // Must reference the real venv path
    assert.ok(service.includes('/media/model-cache/github/_work/searxng'));
  });
});
