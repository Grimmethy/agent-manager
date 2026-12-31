'use strict';

// Questions and work go up a chain (Feature Forge 'Questions and work go up a chain...', owner 2026-12-20): developer -> dev-manager -> ceo -> owner.
// Who reports to whom, and which kinds of question only the owner may answer, are data: src/chain.json, read on every call so an edit applies at once.
// A role with no manager in the table reports to "noManager" (the CEO). Nothing is above "top" (the owner).

const fs = require('fs');
const path = require('path');

const CHAIN_FILE = path.join(__dirname, 'chain.json');

function readChain(file = CHAIN_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The role behind a holder: 'developer' for the developer of one entry ('developer:<slug>'), the holder itself otherwise.
function roleOf(holder) {
  const id = typeof holder === 'string' ? holder.trim() : '';
  return id.startsWith('developer:') ? 'developer' : id;
}

// The holder a question goes to after `role`, or null when `role` is the top of the chain.
function nextHolder(role, chain = readChain()) {
  const id = roleOf(role);
  if (!id) throw new Error('chain: a role is required');
  if (id === chain.top) return null;
  return Object.prototype.hasOwnProperty.call(chain.managers, id) ? chain.managers[id] : chain.noManager;
}

// Who holds a question from `fromRole` when it belongs to a Feature Forge entry: a role whose manager is the developer goes to that
// entry's developer ('developer:<slug>'), or to the general 'developer' when no slug is given. Every other role goes to its own manager.
function holderFor(fromRole, entrySlug, chain = readChain()) {
  const manager = nextHolder(fromRole, chain);
  const slug = typeof entrySlug === 'string' ? entrySlug.trim() : '';
  return manager === 'developer' && slug ? `developer:${slug}` : manager;
}

function isOwnerOnly(kind, chain = readChain()) {
  return chain.ownerOnlyKinds.includes(kind);
}

// True when `role` has its own line in the manager table, or is the top of the chain. False means nextHolder falls back to noManager silently.
function hasManagerLine(role, chain = readChain()) {
  const id = roleOf(role);
  if (!id) return false;
  return id === chain.top || Object.prototype.hasOwnProperty.call(chain.managers, id);
}

module.exports = { CHAIN_FILE, readChain, roleOf, nextHolder, holderFor, isOwnerOnly, hasManagerLine };
