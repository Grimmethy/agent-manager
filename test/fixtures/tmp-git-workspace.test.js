import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { useTmpGitWorkspace } from './tmp-git-workspace.js';

const HELPER_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp-git-workspace.js')).href;

let capturedWorkspace;

describe('useTmpGitWorkspace', () => {
  const getWorkspace = useTmpGitWorkspace();

  function git(args) {
    return execFileSync('git', args, { cwd: getWorkspace(), encoding: 'utf8' });
  }

  it('returns a path equal to its realpath', async () => {
    const ws = getWorkspace();
    capturedWorkspace = ws;
    assert.equal(ws, await realpath(ws));
  });

  it('has a clean working tree', () => {
    assert.equal(git(['status', '--porcelain']), '');
  });

  it('has an empty root commit', () => {
    assert.equal(git(['show', '--stat', '--format=', 'HEAD']), '');
  });

  it('uses the fixed git identity and config', () => {
    assert.equal(git(['config', '--get', 'user.name']).trim(), 'fixture');
    assert.equal(git(['config', '--get', 'user.email']).trim(), 'fixture@example.invalid');
    assert.equal(git(['config', '--get', 'core.fsmonitor']).trim(), 'false');
    assert.equal(git(['config', '--get', 'commit.gpgsign']).trim(), 'false');
  });
});

describe('useTmpGitWorkspace throwing child', () => {
  it('removes the workspace even when the test throws', () => {
    const script = [
      "import { describe, it } from 'node:test';",
      `import { useTmpGitWorkspace } from ${JSON.stringify(HELPER_URL)};`,
      "describe('child', () => {",
      '  const getWorkspace = useTmpGitWorkspace();',
      "  it('throws', () => {",
      '    console.log(`WORKSPACE=${getWorkspace()}`);',
      "    throw new Error('boom');",
      '  });',
      '});',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    const match = /WORKSPACE=(.+)/.exec(result.stdout);
    assert.ok(match, `child did not print workspace path:\n${result.stdout}`);
    assert.equal(existsSync(match[1].trim()), false);
  });
});

after(() => {
  assert.ok(capturedWorkspace, 'workspace path was never captured');
  assert.equal(existsSync(capturedWorkspace), false, 'workspace directory was not removed after the suite');
});
