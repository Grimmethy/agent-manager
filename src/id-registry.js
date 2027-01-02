'use strict';

const ID_PATTERN = /^[a-z0-9][a-z0-9-_.]*$/;

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return value;
}

function assertId(def, name) {
  if (def === null || typeof def !== 'object') throw new Error(`${name}: definition must be an object`);
  const id = def.id;
  if (typeof id !== 'string' || id === '' || !ID_PATTERN.test(id)) {
    throw new Error(`${name}: invalid id ${String(id)} (must match ${String(ID_PATTERN)})`);
  }
}

function createIdRegistry({ name, validate } = {}) {
  const registryName = String(name);
  const defs = new Map();
  let frozenList = Object.freeze([]);
  const listeners = new Set();

  function notify(list) {
    for (const record of [...listeners]) {
      if (!listeners.has(record)) continue;
      try {
        record.fn(list);
      } catch (err) {
        console.error(`[${registryName}] listener failed:`, err);
      }
    }
  }

  function rebuild() {
    frozenList = Object.freeze([...defs.values()]);
    notify(frozenList);
  }

  function define(def) {
    assertId(def, registryName);
    if (typeof validate === 'function') validate(def);
    return deepFreeze(def);
  }

  function register(def) {
    const frozen = define(def);
    defs.set(frozen.id, frozen);
    rebuild();
    return frozen;
  }

  function unregister(id) {
    if (!defs.delete(id)) return false;
    rebuild();
    return true;
  }

  function get(id) {
    return defs.get(id);
  }

  function snapshot() {
    return frozenList;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') throw new Error(`${registryName}: subscribe requires a function`);
    const record = { fn };
    listeners.add(record);
    return function unsubscribe() {
      listeners.delete(record);
    };
  }

  return { define, register, unregister, get, snapshot, subscribe };
}

module.exports = { createIdRegistry };
