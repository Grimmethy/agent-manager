'use strict';

// response-queue-cli.js -- prints the waiting questions in handling order, as JSON on stdout.
// Read-only: listOpen() reads the question store and order() ranks the result. Nothing is written here.

const path = require('node:path');
const { listOpen } = require('./question.js');
const { order } = require('./response-queue.js');
const rules = require(path.join(__dirname, 'response-queue.rules.json'));

// An answered question not yet delivered waits on a reply; an open question waits on its holder.
function queue() {
  const items = listOpen().map((q) => ({
    ...q,
    kind: q.answer || q.undelivered ? 'answer-awaiting-reply' : 'role-question',
    waitingSince: q.since,
  }));
  return order(items, rules);
}

if (require.main === module) {
  try {
    process.stdout.write(JSON.stringify(queue()));
  } catch (e) {
    console.error(`response queue: ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
}

module.exports = { queue };
