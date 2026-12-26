// Tests for forge.js: asserts that all four forge render functions are defined as globals
// after loading forge.js in a vm context.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const forgeSrc = readFileSync(join(__dirname, 'forge.js'), 'utf8');

test('tokenfold.js defines renderTokenfoldTab as a global function', () => {
  const tokenfoldSrc = readFileSync(join(__dirname, 'tokenfold.js'), 'utf8');
  const ctx = vm.createContext({
    document: { getElementById: () => ({ innerHTML: '', querySelector: () => null }), addEventListener: () => {} },
    location: { hostname: 'localhost' },
    fetchJson: async () => ({}),
    escapeHtml: (s) => s,
    escapeAttr: (s) => s,
    showToast: () => {},
  });
  vm.runInContext(tokenfoldSrc, ctx);
  assert.strictEqual(typeof ctx.renderTokenfoldTab, 'function');
});

test('forge.js defines renderPromptForgeTab as a global function', () => {
  const ctx = vm.createContext({
    document: { getElementById: () => ({ innerHTML: '', querySelector: () => null }), addEventListener: () => {} },
    location: { hostname: 'localhost' },
    fetchJson: async () => ({}),
    escapeHtml: (s) => s,
    escapeAttr: (s) => s,
    showToast: () => {},
  });
  vm.runInContext(forgeSrc, ctx);
  assert.strictEqual(typeof ctx.renderPromptForgeTab, 'function');
});

test('forge.js defines renderAdForgeTab as a global function', () => {
  const ctx = vm.createContext({
    document: { getElementById: () => ({ innerHTML: '', querySelector: () => null }), addEventListener: () => {} },
    location: { hostname: 'localhost' },
    fetchJson: async () => ({}),
    escapeHtml: (s) => s,
    escapeAttr: (s) => s,
    showToast: () => {},
  });
  vm.runInContext(forgeSrc, ctx);
  assert.strictEqual(typeof ctx.renderAdForgeTab, 'function');
});

test('forge.js defines renderScriptForgeTab as a global function', () => {
  const ctx = vm.createContext({
    document: { getElementById: () => ({ innerHTML: '', querySelector: () => null }), addEventListener: () => {} },
    location: { hostname: 'localhost' },
    fetchJson: async () => ({}),
    escapeHtml: (s) => s,
    escapeAttr: (s) => s,
    showToast: () => {},
  });
  vm.runInContext(forgeSrc, ctx);
  assert.strictEqual(typeof ctx.renderScriptForgeTab, 'function');
});
