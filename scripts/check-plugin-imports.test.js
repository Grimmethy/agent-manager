'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { derivePublicModules } = require('./check-plugin-imports.js');

// A throwaway src/ dir containing only foo.js (no sdk/), so fixtures never touch the real src/.
function fixtureSrc() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpi-src-'));
  fs.writeFileSync(path.join(root, 'foo.js'), '');
  return root;
}

test('returns a named src module when the doc has a contract section', () => {
  const doc = '# API\n\n## The contract\n\n| `agent-manager/src/foo.js` | `x` | note |\n';
  assert.deepStrictEqual(derivePublicModules(doc, fixtureSrc()), ['foo.js']);
});

test('throws when the doc has no "## The contract" heading', () => {
  const doc = '# API\n\n## Something else\n\n| `src/foo.js` |\n';
  assert.throws(() => derivePublicModules(doc, fixtureSrc()), /## The contract/);
});

test('throws when no doc-named module resolves and src/sdk is absent', () => {
  const doc = '## The contract\n\n| `src/missing.js` |\n';
  assert.throws(() => derivePublicModules(doc, fixtureSrc()), /names no existing src/);
});
