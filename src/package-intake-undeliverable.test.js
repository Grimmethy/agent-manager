'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createServer } = require('./package-intake-server.js');

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

test('POST /undeliverable finds the original by folder, files once and files nothing on a repeat', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'undeliverable-'));
  const pipe = path.join(root, 'pipe');
  const nodes = path.join(root, 'nodes');
  fs.mkdirSync(nodes, { recursive: true });
  fs.writeFileSync(path.join(nodes, 'nodes.json'), JSON.stringify({ n1: {} }));
  fs.writeFileSync(path.join(nodes, 'nodes-tokens.json'), JSON.stringify({ n1: 'test-value' }));
  const cases = [
    ['blocked', 'in-blocked', 'pending', 'filed'],
    ['needs-clarification', 'in-nc', 'pending', 'filed'],
    [path.join('done', '_archived', '2026-12'), 'in-archive', 'done', 'filed'],
    ['pending', 'in-pending', 'blocked', 'skipped'],
    [path.join('drafting', 'worker-x'), 'in-drafting', 'blocked', 'skipped'],
    [path.join('done', '_archived_no_action'), 'denied', 'done', 'skipped'],
  ];
  for (const [folder, id, status] of cases) {
    fs.mkdirSync(path.join(pipe, 'queue', folder), { recursive: true });
    fs.writeFileSync(path.join(pipe, 'queue', folder, `${id}.json`), JSON.stringify({ id, status }));
  }
  const domains = path.join(pipe, 'task-domains.json');
  fs.writeFileSync(domains, JSON.stringify({ adhoc: {} }));
  const env = { AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_NODES_DIR: nodes, AGENT_MANAGER_DOMAINS_PATH: domains, AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(root, 'none.json') };
  const server = createServer({ env });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const post = async (taskId) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/undeliverable`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-value' },
      body: JSON.stringify({ kind: 'undeliverable', nodeId: 'n1', taskId, draftSha: sha(taskId), reason: 'HTTP 409', diff: 'a diff' }),
    });
    return { status: res.status, body: await res.json() };
  };
  const adoptions = () => {
    const dir = path.join(pipe, 'queue', 'adhoc');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('adhoc-adopt')).length : 0;
  };
  try {
    for (const [, id, , outcome] of cases) {
      const first = await post(id);
      assert.deepStrictEqual([id, first.status, first.body.outcome], [id, 200, outcome]);
    }
    assert.strictEqual(adoptions(), 3);
    for (const [, id] of cases) {
      const again = await post(id);
      assert.deepStrictEqual([id, again.status, again.body.outcome], [id, 200, 'duplicate']);
    }
    assert.strictEqual(adoptions(), 3);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
