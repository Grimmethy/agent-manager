// Drain loop entry point (FF-5, piece 5a).
//
// Extends the existing drain loop to handle tasks in needs-work state alongside
// existing cases (drafting, review, verification, merge). The drain loop is
// the periodic entry point that picks up tasks from the queue and routes them
// to the appropriate handler.
//
// In a real implementation this would be a long-running process that wakes on
// task state changes (event-driven) rather than polling. For now, it's a
// function that processes a batch of tasks.

const { handleNeedsWork } = require('./needs-work-handler');
const { checkCredentials } = require('./credentials-check');
const { mergeWithArbitration } = require('./merger');

// Processes a batch of tasks from the queue. Each task is routed to the
// appropriate handler based on its status.
async function drain(tasks, env = process.env) {
  const results = [];
  for (const task of tasks) {
    let result;
    switch (task.status) {
      case 'needs-work':
        result = await handleNeedsWork({ taskId: task.id, claim: task.claim, node: task.node, env });
        break;
      case 'ready-to-merge':
        // Check credentials before merge.
        const creds = checkCredentials(env);
        if (!creds.valid) {
          result = { action: 'block', reason: 'credentials invalid', error: creds.error };
        } else {
          // Merge with GitHub arbitration.
          result = await mergeWithArbitration({
            taskId: task.id,
            claim: task.claim,
            node: task.node,
            token: creds.token,
            env,
          });
        }
        break;
      default:
        result = { action: 'skip', reason: `unknown status: ${task.status}` };
    }
    results.push({ taskId: task.id, result });
  }
  return results;
}

module.exports = {
  drain,
};
