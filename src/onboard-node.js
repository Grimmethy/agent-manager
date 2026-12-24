'use strict';

// Onboards one node: reads its settings from the nodes config, registers it with lanes only (so the stored address survives),
// creates the node token file when it is absent (32 random bytes, mode 0600, umask 077), and delivers the token to the node over
// ssh on stdin. The token never appears in argv, the remote command, stdout or stderr. Returns a Promise of the exit code.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getNodeSettings } = require('./node-config.js');
const { registerNode, readNodeRecord } = require('./node-registry.js');

const SAFE_SSH_ARG = /^[A-Za-z0-9._\/@:-]+$/;
const HEARTBEAT_KEYS = ['heartbeatTimeoutSec', 'heartbeatIntervalSec'];
const REQUIRED_KEYS = ['nodeHost', 'nodeTokenPath', 'lanes', 'tokenFile', ...HEARTBEAT_KEYS];

// A host or path is safe only when it has no quotes, whitespace or shell metacharacters and does not start with a dash.
function isSafeSshArg(value) {
  return typeof value === 'string' && SAFE_SSH_ARG.test(value) && !value.startsWith('-');
}

// Returns the existing token from the file, or creates a new 32-byte hex token at mode 0600 when the file is absent.
function ensureToken(file) {
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (!existing) throw new Error('token file is empty');
    return existing;
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const previous = process.umask(0o077);
  try {
    fs.writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
  } finally {
    process.umask(previous);
  }
  return token;
}

async function onboardNode({
  id,
  env = process.env,
  sshRun,
  readRecord = readNodeRecord,
  // sleep and now are accepted for the heartbeat wait (a later step); unused here.
  sleep,
  now,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const fail = (message) => {
    stderr.write(`onboard: ${message}\n`);
    return 1;
  };

  let settings;
  try {
    settings = getNodeSettings(id, env);
  } catch (e) {
    if (/^unknown node id/.test(e.message)) return fail(`no node config entry for ${id}`);
    return fail(e.message);
  }

  for (const key of REQUIRED_KEYS) {
    if (settings[key] === undefined || settings[key] === null || settings[key] === '') {
      return fail(`missing "${key}" for ${id}`);
    }
  }
  for (const key of HEARTBEAT_KEYS) {
    const n = settings[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
      return fail(`"${key}" must be a positive number for ${id}`);
    }
  }
  if (!Array.isArray(settings.lanes) || settings.lanes.length === 0) {
    return fail(`"lanes" must be a non-empty list for ${id}`);
  }
  for (const key of ['nodeHost', 'nodeTokenPath']) {
    if (!isSafeSshArg(settings[key])) return fail(`refusing unsafe "${key}" for ${id}`);
  }

  try {
    registerNode({ id, lanes: settings.lanes }, env);
  } catch (e) {
    return fail(`registration failed for ${id}: ${e.message}`);
  }

  let record;
  try {
    record = readRecord(id, env);
  } catch (e) {
    return fail(`could not read record for ${id}: ${e.message}`);
  }
  if (!record) return fail(`no record for ${id} after registration`);

  let token;
  try {
    token = ensureToken(settings.tokenFile);
  } catch (e) {
    return fail(`token file ${settings.tokenFile}: ${e.message}`);
  }

  let result;
  try {
    result = await sshRun({
      host: settings.nodeHost,
      remoteCmd: `umask 077; cat > ${settings.nodeTokenPath}`,
      stdin: token,
    });
  } catch (e) {
    return fail(`ssh token delivery to ${id} failed: ${String(e.message).split(token).join('[token]')}`);
  }
  if (!result || result.code !== 0) {
    const detail = String((result && result.stderr) || '').trim().split(token).join('[token]');
    return fail(`ssh token delivery to ${id} failed (exit ${result ? result.code : 'none'}): ${detail}`);
  }

  stdout.write(`onboard: ${id} registered and token delivered\n`);
  return 0;
}

// Default transport: ssh with a fixed argv (no shell), the token written to stdin only.
function defaultSshRun({ host, remoteCmd, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['--', host, remoteCmd], { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end(stdin);
  });
}

async function main(argv = [], deps = {}) {
  const id = argv[0];
  if (!id) {
    (deps.stderr || process.stderr).write('usage: onboard <node-id>\n');
    return 1;
  }
  return onboardNode({
    env: process.env,
    readRecord: readNodeRecord,
    sshRun: defaultSshRun,
    stdout: process.stdout,
    stderr: process.stderr,
    ...deps,
    id,
  });
}

module.exports = { onboardNode, main };
