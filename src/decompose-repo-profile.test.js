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

  // --- language profile tests ---

  it('Python-only fixture: language.extensions and language.folders', () => {
    const paths = [
      'tools/grillbot/answer.py',
      'tools/grillbot/process_nc_tick.py',
      'tests/test_answer.py',
      'tests/test_process.py',
    ];
    const { language } = buildRepoProfile(paths);
    assert.deepEqual(language.extensions, ['py']);
    // Only top-level folders containing .py files are source folders.
    assert.deepEqual(language.folders.sort(), ['tests/', 'tools/grillbot/'].sort());
  });

  it('language.folders excludes non-source folders (docs/ with only .md)', () => {
    const paths = [
      'tools/grillbot/answer.py',
      'docs/guide.md',
      'docs/README.md',
    ];
    const { language } = buildRepoProfile(paths);
    assert.deepEqual(language.extensions, ['md', 'py']);
    // md is dominant (2 files) vs py (1 file), so docs/ is the source folder.
    assert.deepEqual(language.folders, ['docs/']);
  });

  it('language.folders is empty when all files are in root', () => {
    const paths = ['setup.py', 'README.md', 'LICENSE'];
    const { language } = buildRepoProfile(paths);
    assert.deepEqual(language.folders, []);
  });

  it('language.extensions is sorted and unique', () => {
    const paths = ['a/x.py', 'b/y.js', 'c/z.py', 'd/w.js'];
    const { language } = buildRepoProfile(paths);
    assert.deepEqual(language.extensions, ['js', 'py']);
  });

  it('parentNamedFiles is passed through', () => {
    const paths = ['a/x.py'];
    const named = ['tools/grillbot/answer.py', 'tests/test_answer.py'];
    const { parentNamedFiles } = buildRepoProfile(paths, { parentNamedFiles: named });
    assert.deepEqual(parentNamedFiles, named);
  });
});
