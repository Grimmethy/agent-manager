'use strict';

// The dev manager runs in the home project's lane. A fault in the home repo behind another project's task must still find its queue.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-fix-home-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const project = (label) => {
  const root = path.join(dir, label);
  fs.mkdirSync(path.join(root, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(root, 'task-domains.json'), '{"adhoc":{}}');
  return { label, repoRoot: root, pipelineDir: root, domainsPath: path.join(root, 'task-domains.json') };
};
const home = project('home');
const other = project('other');
const list = path.join(dir, 'projects.json');
fs.writeFileSync(list, JSON.stringify([home, other]));
process.env.AGENT_MANAGER_PROJECTS_PATH = list;
process.env.AGENT_MANAGER_REPO_ROOT = home.repoRoot;
process.env.AGENT_MANAGER_PIPELINE_DIR = home.pipelineDir;
const { actionRoutes } = require('./manager-action-routes.js');

const fileFor = (repo) => {
  const filed = [];
  const fix = { seen: 's', cost: 'c', wanted: 'w', check: 'k', repo, title: 't', where: 'src/x.js', keys: ['one', 'two'] };
  const routes = actionRoutes({
    project: other.repoRoot, pipelineDir: other.pipelineDir, fix, gate: () => ({ action: 'file', fingerprint: 'fp' }),
    fileTask: (input, opts) => { filed.push(JSON.stringify([input, opts])); return { record: { id: 'NEW-1' }, filePath: '/unused' }; },
  });
  return routes['file-fix']({ id: 'T-1' }, { reason: 'stalled', by: 'dev' }).then((result) => ({ result, filed }));
};

test('a fix for the lane\'s own project is filed there when the stalled task belongs to another project', async () => {
  const { result, filed } = await fileFor('home');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(filed.length, 1);
  assert.ok(filed[0].includes(home.pipelineDir), filed[0]);
});

test('a repo that is not registered still files nothing', async () => {
  const { result, filed } = await fileFor('unknown');
  assert.equal(result.ok, false);
  assert.match(result.reason, /no registered queue owns repo unknown/);
  assert.equal(filed.length, 0);
});
