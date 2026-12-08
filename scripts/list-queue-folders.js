'use strict';

// Prints the pipeline queue folder names (the QUEUE_STATES list in src/task-anywhere.js),
// one per line. Requiring this module has no side effects; the CLI runs only when executed directly.

const { QUEUE_STATES } = require('../src/task-anywhere.js');

function main() {
  for (const name of QUEUE_STATES) {
    process.stdout.write(name + '\n');
  }
}

if (require.main === module) {
  main();
}

module.exports = { main };
