'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

test('every template under systemd/ is listed in MANIFEST and every MANIFEST entry exists', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const templateDir = path.join(repoRoot, 'systemd', 'user');
  const manifestPath = path.join(templateDir, 'MANIFEST');

  // Read manifest
  const manifestContent = fs.readFileSync(manifestPath, 'utf8');
  const manifestLines = manifestContent.trim().split('\n').filter(l => l.trim());

  // Get all template files (excluding MANIFEST itself and directories)
  const allFiles = fs.readdirSync(templateDir);
  const templateFiles = [];
  for (const file of allFiles) {
    if (file === 'MANIFEST') continue;
    const fullPath = path.join(templateDir, file);
    const stat = fs.statSync(fullPath);
    if (stat.isFile()) {
      templateFiles.push(file);
    } else if (stat.isDirectory()) {
      // Include files in subdirectories
      const subFiles = fs.readdirSync(fullPath).map(f => `${file}/${f}`);
      templateFiles.push(...subFiles);
    }
  }

  // Check: every template file is in manifest
  for (const file of templateFiles) {
    const inManifest = manifestLines.some(line => line.startsWith(file + ' '));
    assert.ok(inManifest, `${file} not found in MANIFEST`);
  }

  // Check: every MANIFEST entry exists as a file
  for (const line of manifestLines) {
    const [templatePath] = line.split(' ');
    const fullPath = path.join(templateDir, templatePath);
    assert.ok(fs.existsSync(fullPath), `Template ${templatePath} not found on disk`);
  }
});

const repoRoot = path.resolve(__dirname, '..');
const templateDir = path.join(repoRoot, 'systemd', 'user');

// Every .service and .conf template, as { name, text }, including drop-in subdirectories.
function unitTemplates() {
  const out = [];
  const isUnit = f => f.endsWith('.service') || f.endsWith('.conf');
  for (const file of fs.readdirSync(templateDir)) {
    const full = path.join(templateDir, file);
    if (fs.statSync(full).isFile()) {
      if (isUnit(file)) out.push({ name: file, text: fs.readFileSync(full, 'utf8') });
    } else if (fs.statSync(full).isDirectory()) {
      for (const sub of fs.readdirSync(full)) {
        if (isUnit(sub)) {
          out.push({ name: `${file}/${sub}`, text: fs.readFileSync(path.join(full, sub), 'utf8') });
        }
      }
    }
  }
  return out;
}

test('every Environment= key in a unit template is named in docs/agents/nodes.md', () => {
  const doc = fs.readFileSync(path.join(repoRoot, 'docs', 'agents', 'nodes.md'), 'utf8');
  const keys = new Set();
  for (const { text } of unitTemplates()) {
    for (const line of text.split('\n')) {
      const m = /^\s*Environment=([A-Z][A-Z0-9_]*)=/.exec(line);
      if (m) keys.add(m[1]);
    }
  }
  assert.ok(keys.size > 0, 'expected at least one Environment= key in the unit templates');
  for (const key of keys) {
    assert.match(doc, new RegExp(`\\b${key}\\b`), `${key} is set in a unit template but not documented in docs/agents/nodes.md`);
  }
});

test('no unit template contains a bearer or token literal or an IPv4 address', () => {
  const forbidden = [
    [/Bearer\s/i, 'bearer literal'],
    [/\b[0-9a-f]{32,}\b/i, 'long hex value (token-like)'],
    [/\b[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9])/, 'long base64-like value (token-like)'],
    [/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, 'IPv4 address literal (must come from config)'],
  ];
  for (const { name, text } of unitTemplates()) {
    for (const [re, what] of forbidden) {
      assert.ok(!re.test(text), `${name} contains a ${what}`);
    }
  }
});

// Exact directive lines each changed unit or drop-in must keep. Exact-line matching
// means removing or altering any of them fails the test.
const REQUIRED = {
  'am-node-heartbeat.service': [
    'Environment=AGENT_MANAGER_NODE_ID={{NODE_NAME}}',
    'Environment=AGENT_MANAGER_NODE_URL={{CODE_URL}}',
    'Environment=AGENT_MANAGER_NODE_TOKEN_FILE={{ENV_FILE}}',
    'ExecStart=/usr/bin/node /{{REPO_DIR}}/src/node-heartbeat.js',
  ],
  'am-node-intake.service': [
    'Environment=AGENT_MANAGER_NODES_BIND={{CODE_URL}}',
    'Environment=AGENT_MANAGER_NODES_REGISTRY_URL={{CODE_URL}}',
    'Environment=AGENT_MANAGER_NOTIFY_URL={{CODE_URL}}',
    'ExecStart=/usr/bin/node /{{REPO_DIR}}/src/node-registry-server.js',
    'Restart=on-failure',
    'WantedBy=default.target',
  ],
  'am-node-heartbeat.service.d/restart-units.conf': [
    'RestartUnits=am-node-pull.service',
  ],
  'am-node-heartbeat.service.d/skills-pull.conf': [
    'Requires=am-node-pull.service',
    'After=am-node-pull.service',
    'ExecStartPost=/usr/bin/node /{{REPO_DIR}}/src/node-pull.js --daemon',
  ],
};

test('each changed unit and drop-in keeps its required directive lines', () => {
  const byName = new Map(unitTemplates().map(u => [u.name, u.text]));
  for (const [name, required] of Object.entries(REQUIRED)) {
    assert.ok(byName.has(name), `${name} is missing from systemd/user`);
    const lines = byName.get(name).split('\n').map(l => l.trim());
    for (const directive of required) {
      assert.ok(lines.includes(directive), `${name} is missing the directive: ${directive}`);
    }
  }
});

test('every .service template has a [Service] section with an ExecStart= line', () => {
  for (const { name, text } of unitTemplates()) {
    if (!name.endsWith('.service')) continue;
    assert.ok(/^\[Service\]\s*$/m.test(text), `${name} has no [Service] section`);
    assert.ok(/^ExecStart=\S/m.test(text), `${name} has no ExecStart= line`);
  }
});
