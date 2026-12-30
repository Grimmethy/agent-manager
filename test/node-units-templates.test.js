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
