import '../test-tmp-cleanup.js';   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath, isCaseInsensitive } from './canonical-path.js';

describe('canonicalPath', () => {
  it('strips trailing slashes', () => {
    assert.equal(canonicalPath('/a/b/'), canonicalPath('/a/b'));
    assert.equal(canonicalPath('/a/b//'), canonicalPath('/a/b'));
  });

  it('converts backslashes to forward slashes', () => {
    if (process.platform === 'win32') {
      assert.equal(canonicalPath('C:\\a\\b'), canonicalPath('C:/a/b'));
    }
  });

  it('resolves . and .. segments', () => {
    assert.equal(canonicalPath('/a/b/../c'), canonicalPath('/a/c'));
    assert.equal(canonicalPath('/a/./b'), canonicalPath('/a/b'));
    assert.equal(canonicalPath('/a/b/.'), canonicalPath('/a/b'));
  });

  it('resolves symlinks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-path-test-'));
    const realDir = path.join(tmpDir, 'real');
    const linkDir = path.join(tmpDir, 'link');
    
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, linkDir);
    
    const canonicalReal = canonicalPath(realDir);
    const canonicalLink = canonicalPath(linkDir);
    
    assert.equal(canonicalReal, canonicalLink, 'symlink and target should produce same canonical path');
    
    // Cleanup
    fs.unlinkSync(linkDir);
    fs.rmdirSync(realDir);
    fs.rmdirSync(tmpDir);
  });

  it('handles nonexistent paths without throwing', () => {
    const nonexistent = '/tmp/this/path/does/not/exist/xyz123';
    const result = canonicalPath(nonexistent);
    // Should return the resolved path without the trailing slash
    assert.ok(result.length > 0);
    assert.ok(!result.endsWith('/'));
  });

  it('lowercases on case-insensitive filesystems', () => {
    if (isCaseInsensitive()) {
      const upper = '/A/B/C';
      const lower = '/a/b/c';
      assert.equal(canonicalPath(upper), canonicalPath(lower));
    }
  });

  it('preserves case on case-sensitive filesystems', () => {
    if (!isCaseInsensitive()) {
      const upper = '/A/B/C';
      const lower = '/a/b/c';
      assert.notEqual(canonicalPath(upper), canonicalPath(lower));
    }
  });

  it('handles root path', () => {
    const root = '/';
    const result = canonicalPath(root);
    assert.equal(result, '/');
  });

  it('handles relative paths', () => {
    const rel1 = './src/utils';
    const rel2 = 'src/utils';
    const canonical1 = canonicalPath(rel1);
    const canonical2 = canonicalPath(rel2);
    // Both should resolve to the same absolute path
    assert.equal(canonical1, canonical2);
  });

  it('throws on empty string', () => {
    assert.throws(() => canonicalPath(''), TypeError);
  });

  it('throws on non-string', () => {
    assert.throws(() => canonicalPath(123), TypeError);
    assert.throws(() => canonicalPath(null), TypeError);
    assert.throws(() => canonicalPath(undefined), TypeError);
  });
});
