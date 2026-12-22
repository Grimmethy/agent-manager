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

// The holder a question goes to after `role`, or null when `role` is the top of the chain.
function nextHolder(role, chain = readChain()) {
  const id = typeof role === 'string' ? role.trim() : '';
  if (!id) throw new Error('chain: a role is required');
  if (id === chain.top) return null;
  return Object.prototype.hasOwnProperty.call(chain.managers, id) ? chain.managers[id] : chain.noManager;
}

function isOwnerOnly(kind, chain = readChain()) {
  return chain.ownerOnlyKinds.includes(kind);
}

module.exports = { CHAIN_FILE, readChain, nextHolder, isOwnerOnly };
