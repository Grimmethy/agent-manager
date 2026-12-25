'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Fixtures live in a fresh temp dir; the plugin manifest is redirected there so the real
// plugins.json and registry are never touched.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'am-dup-plugin-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const manifestPath = path.join(tmp, 'plugins.json');
process.env.AGENT_MANAGER_PLUGINS_MANIFEST = manifestPath;
const CONFIG = path.join(__dirname, '..', 'src', 'config.js');

// A plugin that counts how many times it was executed, keyed by its name.
function makePlugin(name) {
  const file = path.join(tmp, `${name}.js`);
  const key = JSON.stringify(name);
  fs.writeFileSync(file,
    `globalThis.__dupPluginLoads = globalThis.__dupPluginLoads || {};\n` +
    `globalThis.__dupPluginLoads[${key}] = (globalThis.__dupPluginLoads[${key}] || 0) + 1;\n` +
    `module.exports = {};\n`);
  return file;
}

function writeManifest(registerPaths) {
  fs.writeFileSync(manifestPath, JSON.stringify(
    registerPaths.map((p) => ({ name: path.basename(p), registerPath: p, enabled: true })),
  ));
}

// Re-require config.js so its module-level `registered` guard starts false.
function freshEnsureRegistered() {
  delete require.cache[require.resolve(CONFIG)];
  return require(CONFIG).ensureRegistered;
}

test('two configured paths sharing a realpath make ensureRegistered() throw, naming both', () => {
  const real = makePlugin('dup-real');
  const link = path.join(tmp, 'dup-link.js');
  fs.symlinkSync(real, link);
  writeManifest([real, link]);
  const ensureRegistered = freshEnsureRegistered();

  const origError = console.error;
  console.error = () => {};
  try {
    assert.throws(
      () => ensureRegistered(),
      (err) => err.message.includes(real) && err.message.includes(link),
    );
  } finally {
    console.error = origError;
  }
});

test('a normal load of two distinct plugins succeeds, requires each once, and is a no-op on repeat', () => {
  const a = makePlugin('ok-a');
  const b = makePlugin('ok-b');
  writeManifest([a, b]);
  const ensureRegistered = freshEnsureRegistered();

  assert.doesNotThrow(() => ensureRegistered());
  assert.equal(globalThis.__dupPluginLoads['ok-a'], 1);
  assert.equal(globalThis.__dupPluginLoads['ok-b'], 1);

  // Once-per-process guard: a second call neither re-requires nor throws.
  assert.doesNotThrow(() => ensureRegistered());
  assert.equal(globalThis.__dupPluginLoads['ok-a'], 1);
  assert.equal(globalThis.__dupPluginLoads['ok-b'], 1);
});
