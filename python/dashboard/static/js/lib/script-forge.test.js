const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('script-forge.js defines renderScriptForgeTab as a global function', () => {
  const src = fs.readFileSync(path.join(__dirname, 'script-forge.js'), 'utf8');
  const ctx = {
    document: { getElementById: () => null },
    location: { hostname: 'localhost' },
    fetchJson: async () => ({}),
    escapeAttr: (s) => String(s),
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'script-forge.js' });
  assert.strictEqual(typeof ctx.renderScriptForgeTab, 'function');
});
