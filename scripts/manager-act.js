#!/usr/bin/env node
'use strict';

// FF-48: the developer, dev-manager and CEO chats can take the same actions on a case from the chat.
// A role chat is an ordinary chat that works under a role skill; no session record holds a role.
// So the chat runs one command, scripts/manager-act.js, with one JSON object on stdin: taskId, action,
// by, reason and, where the action needs it, text. The command finds the task's real record, runs
// takeAction of src/manager-action.js with the real routes of src/manager-action-routes.js, and prints
// one sentence for the chat. It writes no queue file and adds no critical item.
//
// The three role names are the chat roles: developer, dev-manager, ceo. The owner is not a chat role
// and is refused by name. P-2: src/manager-action.js stays the only list of actions and checks and
// src/manager-action-routes.js the only way they are carried out. The command joins them and adds no
// rule of its own but the three role names.
//
// Failure states: an action is refused -> the refusal and its reason stay on the task's history and
// go to the next role up by the same call. The "go up one step" is the chat's job: the script outputs
// the refusal in a form the chat can forward; it does not write a queue file or add a critical item.

const fs = require('fs');
const path = require('path');
const { takeAction } = require('../src/manager-action.js');
const { actionRoutes } = require('../src/manager-action-routes.js');
const { readChain, nextHolder } = require('../src/chain.js');
const { find: ownerFind } = require('../src/queue-owner.js');

const ROLES = ['developer', 'dev-manager', 'ceo'];
const REQUIRED_FIELDS = ['taskId', 'action', 'by', 'reason'];

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
    // If stdin is already closed (no data), emit immediately.
    if (process.stdin.readableEnded) resolve('');
  });
}

function parseInput(raw) {
  if (!raw || !raw.trim()) return { ok: false, reason: 'empty input' };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, reason: `invalid JSON: ${err.message}` };
  }
}

function validateFields(obj) {
  for (const field of REQUIRED_FIELDS) {
    if (typeof obj[field] !== 'string' || !obj[field].trim()) {
      return { ok: false, reason: `${field} is required` };
    }
  }
  return { ok: true };
}

function validateRole(by) {
  if (!ROLES.includes(by)) {
    return { ok: false, reason: `${by} is not a chat role` };
  }
  return { ok: true };
}

function findTask(taskId) {
  const pipelineDir = process.env.PIPELINE_DIR || path.join(__dirname, '..', 'pipeline');
  const record = ownerFind(taskId, { pipelineDir });
  if (!record) return { ok: false, reason: `task ${taskId} not found` };
  return { ok: true, value: record };
}

async function main() {
  const raw = await readStdin();
  const parsed = parseInput(raw);
  if (!parsed.ok) {
    console.error(`Error: ${parsed.reason}`);
    process.exit(1);
  }
  const input = parsed.value;

  const fields = validateFields(input);
  if (!fields.ok) {
    console.error(`Error: ${fields.reason}`);
    process.exit(1);
  }

  const roleCheck = validateRole(input.by);
  if (!roleCheck.ok) {
    console.error(`Error: ${roleCheck.reason}`);
    process.exit(1);
  }

  const taskCheck = findTask(input.taskId);
  if (!taskCheck.ok) {
    console.error(`Error: ${taskCheck.reason}`);
    process.exit(1);
  }
  const taskRecord = taskCheck.value;

  const pipelineDir = process.env.PIPELINE_DIR || path.join(__dirname, '..', 'pipeline');
  const routes = actionRoutes({
    text: input.text || '',
    project: process.env.PROJECT || '',
    pipelineDir,
  });

  const result = await takeAction(
    { task: taskRecord, action: input.action, reason: input.reason, by: input.by, text: input.text },
    routes,
  );

  if (result.ok) {
    console.log(`Action ${input.action} on ${input.taskId} succeeded.`);
  } else {
    const chain = readChain();
    const nextRole = nextHolder(input.by, chain);
    if (nextRole) {
      console.log(`Refused: ${result.reason}. Forwarding to ${nextRole}.`);
    } else {
      console.log(`Refused: ${result.reason}.`);
    }
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
