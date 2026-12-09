#!/usr/bin/env node
// One-shot manual sweep: releases dirty-clone apply blocks for repos whose apply hold is clear.
// Run once, by hand. Nothing else invokes this file.
// Usage: node scripts/sweep-dirty-clone-blocks.js
'use strict';

const fs = require('fs');
const path = require('path');
const { getConfig } = require('../src/config.js');
const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
const { sweepDirtyCloneBlocks } = require('../src/dirty-clone-release.js');

function main() {
  const { pipelineDir, repoRoot, applyRepoRoot } = getConfig();
  const queueDir = path.join(pipelineDir, 'queue');
  const blockedDir = path.join(queueDir, 'blocked');
  const approvedDir = path.join(queueDir, 'approved');
  const repos = [...new Set([repoRoot, applyRepoRoot].filter(Boolean))];

  const listBlocked = () => {
    if (!fs.existsSync(blockedDir)) return [];
    return fs.readdirSync(blockedDir)
      .filter((n) => n.endsWith('.json'))
      .flatMap((n) => {
        try { return [JSON.parse(fs.readFileSync(path.join(blockedDir, n), 'utf8'))]; } catch { return []; }
      });
  };

  const saveRecord = (rec) => {
    fs.mkdirSync(approvedDir, { recursive: true });
    fs.writeFileSync(path.join(approvedDir, `${rec.id}.json`), JSON.stringify(rec, null, 2));
    fs.unlinkSync(path.join(blockedDir, `${rec.id}.json`));
  };

  const examined = listBlocked().length;
  const result = sweepDirtyCloneBlocks({
    listRepos: () => repos,
    isHeld: (repo) => Boolean(getRepoApplyHold(repo)),
    listBlocked,
    saveRecord,
  });
  const stillBlocked = listBlocked().length;

  console.log(`dirty-clone sweep summary`);
  console.log(`  repos checked:      ${repos.length} (${repos.join(', ')})`);
  console.log(`  blocked examined:   ${examined}`);
  console.log(`  released to approved: ${result.released.length}`);
  console.log(`  repos still held:   ${result.heldRepos.length}${result.heldRepos.length ? ` (${result.heldRepos.join(', ')})` : ''}`);
  console.log(`  still blocked:      ${stillBlocked}`);
  if (result.released.length) console.log(`  released ids: ${result.released.join(', ')}`);
}

try {
  main();
} catch (err) {
  console.error(`sweep-dirty-clone-blocks failed: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
}
