'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFileTool, listDirectoryTool } = require('./local-tool-fs-tools.js');
const { grepCodebase } = require('./grep-codebase-tool.js');

function setup(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-tool-reads-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const wt = path.join(base, 'wt');
  const sib = path.join(base, 'sib');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.mkdirSync(sib);
  fs.writeFileSync(path.join(wt, 'src', 'a.js'), 'MARK=own\n');
  fs.writeFileSync(path.join(sib, '.env'), 'MARK=sibling\n');
  fs.writeFileSync(path.join(sib, 'lib.js'), '// lib\n');
  return { wt, sib, roots: [wt, sib], readOnlyRoots: [sib] };
}

test('another name for a sibling credential file does not read or list it', (t) => {
  const { wt, sib, roots, readOnlyRoots } = setup(t);
  fs.symlinkSync(sib, path.join(wt, 'other'));
  fs.symlinkSync(path.join(sib, '.env'), path.join(wt, 'note'));
  for (const p of ['other/.env', 'note']) assert.match(readFileTool(roots, { path: p, readOnlyRoots }).error, /credential-looking/, p);
  assert.deepEqual(listDirectoryTool(roots, { path: 'other', readOnlyRoots }).entries.map((e) => e.name), ['lib.js']);
  assert.equal(readFileTool(roots, { path: 'other/lib.js', readOnlyRoots }).content, '// lib\n');
  assert.equal(readFileTool(roots, { path: 'src/a.js', readOnlyRoots }).content, 'MARK=own\n');
});

test('a search stays inside its root', (t) => {
  const { wt, sib } = setup(t);
  const prevRepo = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = path.dirname(wt);
  t.after(() => { if (prevRepo === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prevRepo; });
  fs.symlinkSync(sib, path.join(wt, 'other'));
  for (const dir of ['../sib', '../sib/.env', 'other', 'src/../../sib']) assert.match(grepCodebase({ query: 'MARK', root: wt, dir }).error, /outside the repo/, dir);
  for (const dir of [undefined, '.', 'src', 'src/a.js']) assert.equal(grepCodebase({ query: 'MARK', root: wt, dir }).length, 1, String(dir));
});

test('a configured folder that is absent does not fail a search of a repo reached through a link', (t) => {
  const { wt } = setup(t);
  const linked = path.join(path.dirname(wt), 'linked');
  fs.symlinkSync(wt, linked);
  const prev = [process.env.AGENT_MANAGER_REPO_ROOT, process.env.AGENT_MANAGER_GREP_DIRS];
  process.env.AGENT_MANAGER_REPO_ROOT = linked;
  process.env.AGENT_MANAGER_GREP_DIRS = 'src,docs';
  t.after(() => ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_GREP_DIRS'].forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; }));
  assert.equal(grepCodebase({ query: 'MARK' }).length, 1);
});
