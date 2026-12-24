'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CHAIN_FILE, readChain, nextHolder, holderFor, isOwnerOnly, hasManagerLine } = require('./chain.js');

test('a cletus question goes to the cletus handler, then the ceo, then the owner', () => {
  assert.strictEqual(nextHolder('cletus'), 'cletus-handler');
  assert.strictEqual(nextHolder('cletus-handler'), 'ceo');
  assert.strictEqual(nextHolder('ceo'), 'owner');
});

test('a role with no manager line is reported as having none, and cletus has one', () => {
  assert.strictEqual(nextHolder('unlisted-role'), 'ceo');
  assert.strictEqual(hasManagerLine('unlisted-role'), false);
  assert.strictEqual(hasManagerLine('cletus'), true);
  assert.strictEqual(hasManagerLine('owner'), true);
  assert.strictEqual(hasManagerLine('constructor'), false);
});

test('a developer question goes to the dev manager, then the ceo, then the owner', () => {
  assert.strictEqual(nextHolder('developer'), 'dev-manager');
  assert.strictEqual(nextHolder('dev-manager'), 'ceo');
  assert.strictEqual(nextHolder('ceo'), 'owner');
});

test('roles for one entry report to the developer, roles across entries to the dev manager', () => {
  const managers = {
    reviewer: 'developer',
    'friction-handler': 'developer',
    'feature-request-handler': 'developer',
    'escalation-handler': 'dev-manager',
    merger: 'dev-manager',
    overseer: 'dev-manager',
    developer: 'dev-manager',
  };
  for (const [role, manager] of Object.entries(managers)) {
    assert.strictEqual(nextHolder(role), manager, role);
  }
});

test('the top of the chain is as it was: dev manager, ceo, owner', () => {
  const chain = readChain();
  assert.strictEqual(chain.managers['dev-manager'], 'ceo');
  assert.strictEqual(chain.managers.ceo, 'owner');
  assert.strictEqual(chain.top, 'owner');
  assert.strictEqual(chain.noManager, 'ceo');
});

test('a handler with an entry slug is held by that entry\'s developer', () => {
  assert.strictEqual(holderFor('reviewer', 'some-entry'), 'developer:some-entry');
  assert.strictEqual(holderFor('friction-handler', ' some-entry '), 'developer:some-entry');
});

test('a handler without an entry slug is held by the general developer', () => {
  assert.strictEqual(holderFor('reviewer'), 'developer');
  assert.strictEqual(holderFor('reviewer', ''), 'developer');
  assert.strictEqual(holderFor('reviewer', '   '), 'developer');
  assert.strictEqual(holderFor('reviewer', null), 'developer');
});

test('a role whose manager is not the developer keeps its own manager, slug or not', () => {
  assert.strictEqual(holderFor('developer', 'some-entry'), 'dev-manager');
  assert.strictEqual(holderFor('merger', 'some-entry'), 'dev-manager');
  assert.strictEqual(holderFor('a-role-added-later', 'some-entry'), 'ceo');
});

test('holderFor reads the table it is given', () => {
  const chain = readChain();
  chain.managers.marketing = 'developer';
  assert.strictEqual(holderFor('marketing', 'some-entry', chain), 'developer:some-entry');
});

test('a role with no manager reports to the ceo', () => {
  assert.strictEqual(nextHolder('marketing'), 'ceo');
  assert.strictEqual(nextHolder('a-role-added-later'), 'ceo');
  assert.strictEqual(nextHolder('constructor'), 'ceo');
});

test('nothing is above the owner', () => {
  assert.strictEqual(nextHolder('owner'), null);
});

test('spaces around a role id are ignored', () => {
  assert.strictEqual(nextHolder(' developer '), 'dev-manager');
});

test('an empty or missing role is refused', () => {
  assert.throws(() => nextHolder(''), /a role is required/);
  assert.throws(() => nextHolder('   '), /a role is required/);
  assert.throws(() => nextHolder(undefined), /a role is required/);
});

test('every role in the table reaches the owner', () => {
  const chain = readChain();
  for (const start of Object.keys(chain.managers)) {
    const seen = new Set();
    let at = start;
    while (at !== 'owner') {
      assert.ok(!seen.has(at), `the chain from ${start} loops at ${at}`);
      seen.add(at);
      at = nextHolder(at, chain);
    }
  }
});

test('the five owner-only kinds are listed, and another kind is not', () => {
  for (const kind of ['money', 'outward-facing', 'permanent-delete', 'product-choice', 'loosening-a-check']) {
    assert.strictEqual(isOwnerOnly(kind), true, kind);
  }
  assert.strictEqual(isOwnerOnly('naming'), false);
});

test('the table is data: another file changes the answers without a code change', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-'));
  const file = path.join(dir, 'chain.json');
  const changed = readChain(CHAIN_FILE);
  changed.managers.marketing = 'marketing-manager';
  changed.ownerOnlyKinds.push('hiring');
  fs.writeFileSync(file, JSON.stringify(changed));
  const chain = readChain(file);
  assert.strictEqual(nextHolder('marketing', chain), 'marketing-manager');
  assert.strictEqual(isOwnerOnly('hiring', chain), true);
});
