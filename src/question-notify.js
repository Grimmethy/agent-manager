'use strict';

// Sends a recorded answer back to the chat that asked (Feature Forge 'Questions and work go up a chain...', owner 2026-12-20). The chat plugin
// takes it on POST /api/chat/<chat id>/answer and then makes the chat reply. question.js decides when this runs and records what came back.
//
// Where the chat plugin is: AGENT_MANAGER_CHAT_PLUGIN_URL, else the "url" of the agent-manager-chat-plugin entry in <pipeline dir>/plugins.json.
// A scratch pipeline has no plugins.json, so a test reaches no live service unless it names one.
//
// The header: the dashboard's plugin proxy forwards only Content-Type, so a request carrying it cannot have come from a page through the
// dashboard. The chat plugin refuses a delivery without it.

const fs = require('fs');
const path = require('path');

const PLUGIN = 'agent-manager-chat-plugin';
const HEADER = 'X-Question-Delivery';
const TIMEOUT_MS = 5000;

function chatPluginUrl(pipelineDir, env = process.env) {
  const set = String(env.AGENT_MANAGER_CHAT_PLUGIN_URL || '').trim();
  let url = set;
  if (!url) {
    try {
      const plugins = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'plugins.json'), 'utf8'));
      const entry = plugins.find((p) => p && p.name === PLUGIN);
      url = String((entry && entry.url) || '').trim();
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`question: cannot read plugins.json for the chat plugin address: ${e.message}`);
    }
  }
  return url.replace(/\/+$/, '');
}

// { ok: true } when the chat has the answer (also when it already had it). Otherwise { ok: false, reason } with
// closed: true when the chat is gone for good, or unreachable: true when nothing answered.
async function deliver(record, { pipelineDir, env = process.env, fetch: send = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const q = record.question;
  const url = chatPluginUrl(pipelineDir, env);
  if (!url) return { ok: false, unreachable: true, reason: 'no chat plugin address is configured' };
  let response;
  try {
    response = await send(`${url}/api/chat/${encodeURIComponent(q.chatId)}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [HEADER]: '1' },
      body: JSON.stringify({ questionId: record.id, title: record.title, by: q.answer.by, answer: q.answer.text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, unreachable: true, reason: `the chat plugin did not answer: ${(e && e.message) || e}` };
  }
  if (response.ok) return { ok: true };
  if (response.status === 410) return { ok: false, closed: true, reason: 'that chat is closed' };
  return { ok: false, reason: `the chat plugin answered ${response.status}` };
}

// What was said in the chat that asked: { ok: true, turns: [{ role: 'user' | 'assistant', text }] } in time order, or { ok: false, reason }. Turns with no
// text, still being written, failed, or markers of the page itself are left out. Never throws.
async function readChat(chatId, { pipelineDir, env = process.env, fetch: send = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = chatPluginUrl(pipelineDir, env);
  if (!url) return { ok: false, reason: 'no chat plugin address is configured' };
  let session;
  try {
    const response = await send(`${url}/api/chat/${encodeURIComponent(chatId)}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 404) return { ok: false, reason: 'that chat is closed or unknown' };
    if (!response.ok) return { ok: false, reason: `the chat plugin answered ${response.status}` };
    session = await response.json();
  } catch (e) {
    return { ok: false, reason: `the chat plugin did not answer: ${(e && e.message) || e}` };
  }
  if (!session || !Array.isArray(session.transcript)) return { ok: false, reason: 'the chat plugin answered without a transcript' };
  const turns = session.transcript
    .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.text === 'string' && t.text.trim() && !t.pending && !t.error && !t.marker)
    .map((t) => ({ role: t.role, text: t.text.trim() }));
  return { ok: true, turns };
}

module.exports = { deliver, readChat, chatPluginUrl, HEADER, PLUGIN };
