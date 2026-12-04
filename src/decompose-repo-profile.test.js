const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildRepoProfile } = require('./decompose-repo-profile.js');

describe('buildRepoProfile', () => {
  it('returns trackedPaths as a copy of the input array', () => {
    const input = ['a/x.js', 'b/y.py'];
    const { trackedPaths } = buildRepoProfile(input);
    assert.deepEqual(trackedPaths, input);
    // Mutating the output must not affect the input.
    trackedPaths.push('z');
    assert.equal(input.length, 2);
  });

  it('Python-only fixture: tools/grillbot/answer.py and tests/test_answer.py', () => {
    const paths = [
      'tools/grillbot/answer.py',
      'tests/test_answer.py',
    ];
    const { dominantExtByFolder, trackedPaths } = buildRepoProfile(paths);
    assert.deepEqual(trackedPaths, paths);
    assert.equal(dominantExtByFolder.get('tools'), 'py');
    assert.equal(dominantExtByFolder.get('tests'), 'py');
  });

  it('per-folder dominance: a/x.js, a/y.js, a/z.py, b/q.py => a:js, b:py', () => {
    const paths = ['a/x.js', 'a/y.js', 'a/z.py', 'b/q.py'];
    const { dominantExtByFolder } = buildRepoProfile(paths);
    assert.equal(dominantExtByFolder.get('a'), 'js');
    assert.equal(dominantExtByFolder.get('b'), 'py');
  });

  it('root-level files land in the "." folder key', () => {
    const paths = ['README.md', 'CHANGELOG.md', 'LICENSE'];
    const { dominantExtByFolder } = buildRepoProfile(paths);
    assert.equal(dominantExtByFolder.get('.'), 'md');
  });

  it('tie-break picks lexicographically smallest extension', () => {
    // Two files, two extensions in the same folder -> tie -> "js" < "py"
    const paths = ['a/x.js', 'a/y.py'];
    const { dominantExtByFolder } = buildRepoProfile(paths);
    assert.equal(dominantExtByFolder.get('a'), 'js');
  });

  it('empty input returns empty results', () => {
    const { dominantExtByFolder, trackedPaths } = buildRepoProfile([]);
    assert.deepEqual(trackedPaths, []);
    assert.equal(dominantExtByFolder.size, 0);
  });

  it('throws on non-array input', () => {
    assert.throws(() => buildRepoProfile('not-an-array'), {
      name: 'TypeError',
    });
  });
});
