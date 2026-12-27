'use strict';

// role-wake.js -- routes an event or a number to the one role that owns it, and wakes that role by filing one
// question. Owners (agreed 2026-12-21): the dev manager watches how developer work gets done; the CEO watches
// whether the whole operation is moving. Neither role builds code.
//
// No limit is set here and none is invented: limits come only from settings.limits passed by the caller. A name
// with no limit wakes nobody.
//
// A wake files a question with the real store (src/question.js). The question goes to the holder ABOVE fromRole,
// so fromRole 'dev-manager' reaches the ceo and fromRole 'developer' reaches the dev-manager.
// Every wake call adds one JSON line to <homeDir>/instances/wake.log.

const path = require('path');
const realFs = require('fs');
const realQuestion = require('./question.js');

const CEO = 'ceo';
const DEV_MANAGER = 'dev-manager';

const EVENT_OWNERS = { stall: CEO };
const NUMBER_OWNERS = {
  first_try_pass_rate: DEV_MANAGER,
  developer_cases: DEV_MANAGER,
  bad_splits: DEV_MANAGER,
  usage: CEO,
  pacing: CEO,
};

// The line that marks a question as the open wake for a key. One open question per key.
const STALL_KEY = 'Wake key: stall';
const NUMBER_KEY = (name) => `Wake key: number:${name}`;
const LOOP_KEY = (name) => `Wake key: loop:${name}`;

// The fromRole that reaches each owner: a question from X goes to the holder above X.
const ASK_FROM = { [CEO]: DEV_MANAGER, [DEV_MANAGER]: 'developer' };

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function routeEvent(event) {
  return typeof event === 'string' && hasOwn(EVENT_OWNERS, event) ? EVENT_OWNERS[event] : CEO;
}

function ownerOfNumber(name) {
  return typeof name === 'string' && hasOwn(NUMBER_OWNERS, name) ? NUMBER_OWNERS[name] : CEO;
}

function errorText(e) {
  return e && e.message ? e.message : String(e);
}

// True when one line of the question's text is exactly the key.
function hasKeyLine(body, key) {
  return String(body || '').split('\n').some((line) => line.trim() === key);
}

// True when a question still open (waiting, or answered but not delivered) carries the key.
function keyIsOpen(questions, pipelineDir, key) {
  return questions.listOpen({ pipelineDir }).some((q) => hasKeyLine(q.body, key));
}

// Appends one JSON line to <homeDir>/instances/wake.log.
function appendWakeLog(fsImpl, homeDir, entry) {
  const dir = path.join(homeDir, 'instances');
  fsImpl.mkdirSync(dir, { recursive: true });
  fsImpl.appendFileSync(path.join(dir, 'wake.log'), `${JSON.stringify(entry)}\n`);
}

// Joins one error from a write into the result's error text, keeping the first one.
function joinError(current, next) {
  return current ? `${current}; ${next}` : next;
}

// The stall wake. Files ONE open question for the ceo while no open question carries STALL_KEY, whatever task
// stalls next. A later stall is only logged to wake.log. Never throws: a failed question or log write is kept in
// the result's error and in one line passed to log, and the result still names the owning role.
function wakeForStall({ taskId, title, state, homeDir, questions = realQuestion, fs: fsImpl = realFs, log } = {}) {
  const role = routeEvent('stall');
  const id = String(taskId || '');
  const result = { role, woke: false, duplicate: false, error: '', questionId: '' };
  try {
    if (keyIsOpen(questions, homeDir, STALL_KEY)) {
      result.duplicate = true;
    } else {
      const record = questions.fileQuestion(
        {
          fromRole: ASK_FROM[role],
          title: `Stalled tasks: first stall ${id}`,
          body: [
            `Task ${id} (${String(title || '')}) stalled in ${String(state || '')}.`,
            'Later stalls are listed in instances/wake.log under the pipeline folder, one line each.',
            STALL_KEY,
          ].join('\n'),
        },
        { pipelineDir: homeDir },
      );
      result.woke = true;
      result.questionId = record.id;
    }
  } catch (e) {
    result.error = joinError(result.error, errorText(e));
  }
  try {
    appendWakeLog(fsImpl, homeDir, {
      at: new Date().toISOString(),
      event: 'stall',
      role,
      taskId: id,
      woke: result.woke,
      duplicate: result.duplicate,
      error: result.error,
    });
  } catch (e) {
    result.error = joinError(result.error, `wake.log: ${errorText(e)}`);
  }
  if (result.error && typeof log === 'function') {
    log(`wake: stall of ${id} not woken for ${role}: ${result.error}`);
  }
  return result;
}

// The text of a loop question: the loop, its last result, how long ago, its usual gap, and how many items wait.
// A null waiting count (ledger loops) is written as not known.
function loopLines(entry, now) {
  const name = String(entry.name || '');
  const hasLast = typeof entry.lastResultAt === 'number';
  const last = hasLast ? new Date(entry.lastResultAt).toISOString() : 'not known';
  const ago = hasLast ? `${Math.round((now - entry.lastResultAt) / 60000)} min ago` : 'not known';
  const gap = typeof entry.usualGapMs === 'number' ? `${Math.round(entry.usualGapMs / 60000)} min` : 'not known';
  const waiting = typeof entry.waiting === 'number' ? String(entry.waiting) : 'not known';
  return [
    `The ${name} loop has stopped while work waits.`,
    `Last result: ${last} (${ago}).`,
    `Usual gap between results: ${gap}.`,
    `Number waiting: ${waiting}.`,
    'The drain can be restarted from the Workers tab.',
  ];
}

// The loop wake. For each stopped loop, files ONE open question for the ceo while no open question carries
// LOOP_KEY(name). A later stop of the same loop is only logged to wake.log. Never throws: a failed check, question
// or log write is kept in that entry's result and passed to log, and the next entry is still checked.
function wakeForLoops({ loops, homeDir, questions = realQuestion, fs: fsImpl = realFs, log } = {}) {
  const results = [];
  const now = Date.now();
  try {
    const list = Array.isArray(loops) ? loops : [];
    for (const entry of list) {
      const result = { name: '', role: CEO, woke: false, duplicate: false, error: '', questionId: '' };
      try {
        if (!entry || typeof entry !== 'object') throw new Error('malformed loop entry');
        result.name = String(entry.name || '');
        if (entry.stopped !== true) continue;
        const key = LOOP_KEY(result.name);
        if (keyIsOpen(questions, homeDir, key)) {
          result.duplicate = true;
        } else {
          try {
            const record = questions.fileQuestion(
              {
                fromRole: ASK_FROM[CEO],
                title: `Loop stopped: ${result.name}`,
                body: [...loopLines(entry, now), key].join('\n'),
              },
              { pipelineDir: homeDir },
            );
            result.woke = true;
            result.questionId = record.id;
          } catch (e) {
            result.error = joinError(result.error, errorText(e));
          }
        }
      } catch (e) {
        result.error = joinError(result.error, errorText(e));
      }
      try {
        appendWakeLog(fsImpl, homeDir, {
          at: new Date().toISOString(),
          event: 'loop',
          role: CEO,
          loop: result.name,
          woke: result.woke,
          duplicate: result.duplicate,
          error: result.error,
        });
      } catch (e) {
        result.error = joinError(result.error, `wake.log: ${errorText(e)}`);
      }
      if (result.error && typeof log === 'function') {
        log(`wake: loop ${result.name || '(unnamed)'} not woken for ${CEO}: ${result.error}`);
      }
      results.push(result);
    }
  } catch (e) {
    if (typeof log === 'function') log(`wake: loops not checked: ${errorText(e)}`);
  }
  return results;
}

// A reading of a number against its limit from settings.limits. No caller in this step: no number is read yet.
// The first caller added later must catch a store error and keep the owning role.
// No limit for the name: the reading is logged with its owner and the text 'no limit set', and nobody is woken.
// A value above its limit files ONE open question for the owner, keyed NUMBER_KEY(name).
function readNumber({ name, value, settings, homeDir, questions = realQuestion, fs: fsImpl = realFs, log } = {}) {
  const role = ownerOfNumber(name);
  const limits = settings && settings.limits && typeof settings.limits === 'object' ? settings.limits : {};
  const limit = typeof name === 'string' && hasOwn(limits, name) ? limits[name] : undefined;
  const result = { name: String(name || ''), role, woke: false, duplicate: false, error: '', text: '' };
  try {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) {
      result.text = 'no limit set';
    } else if (Number(value) > limit) {
      if (keyIsOpen(questions, homeDir, NUMBER_KEY(name))) {
        result.duplicate = true;
      } else {
        questions.fileQuestion(
          {
            fromRole: ASK_FROM[role],
            title: `Number over its limit: ${name}`,
            body: [`${name} is ${value}, above its limit ${limit}.`, NUMBER_KEY(name)].join('\n'),
          },
          { pipelineDir: homeDir },
        );
        result.woke = true;
      }
    }
  } catch (e) {
    result.error = joinError(result.error, errorText(e));
  }
  try {
    appendWakeLog(fsImpl, homeDir, {
      at: new Date().toISOString(),
      event: 'number',
      role,
      name: result.name,
      value: value === undefined ? null : value,
      woke: result.woke,
      duplicate: result.duplicate,
      error: result.error,
      text: result.text,
    });
  } catch (e) {
    result.error = joinError(result.error, `wake.log: ${errorText(e)}`);
  }
  if (result.error && typeof log === 'function') {
    log(`wake: number ${result.name} not woken for ${role}: ${result.error}`);
  }
  return result;
}

module.exports = { routeEvent, ownerOfNumber, wakeForStall, wakeForLoops, readNumber, STALL_KEY, NUMBER_KEY, LOOP_KEY };
