'use strict';

// Pure: no I/O, no timers, no model calls, never throws, never mutates its input.
// Resolves capability fields from one raw metadata record. Prefers the `capabilities`
// shape and falls back per field to the legacy `modalities` shape. Absent -> null.

function pick(...candidates) {
  for (const c of candidates) {
    if (c !== undefined && c !== null) return c;
  }
  return null;
}

function resolveModelCapabilities(record) {
  const r = record && typeof record === 'object' ? record : {};
  const caps = r.capabilities && typeof r.capabilities === 'object' ? r.capabilities : {};
  const mods = r.modalities && typeof r.modalities === 'object' ? r.modalities : {};
  return {
    contextLength: r.contextLength,
    reasoning: pick(caps.reasoning, mods.reasoning),
    inputModalities: pick(caps.input, mods.input),
  };
}

if (typeof module !== 'undefined') module.exports = { resolveModelCapabilities };
