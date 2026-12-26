'use strict';

// urgent_review_elsewhere in scripts/review-runner.sh: between two home-list items, before an ordinary one is claimed, ask src/critical-review-pick.js and
// src/pool-projects.js --premium-projects reviewer whether another registered project holds a critical or premium review. If so, return 0 (the tick will
// leave the list and the next tick's borrow calls will take it). Critical and premium home items still go first (the picker and --premium-projects both skip
// the active project). When a lookup fails or prints nothing, return 1 (the home list goes on as today).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'review-runner.sh'), 'utf8');
const START = SRC.indexOf('urgent_review_elsewhere() {');
const END = SRC.indexOf('\n}\n', START) + 3;
assert.ok(START > 0 && END > START, 'urgent_review_elsewhere found in review-runner.sh');
const FN = SRC.slice(START, END);

// Build stubs for the JS helpers: a fake critical-review-pick.js and pool-projects.js that return configurable results.
function setupStubs() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'urgent-elsewhere-test-'));

  const srcDir = path.join(tmpDir, 'src');
  const scriptsDir = path.join(tmpDir, 'scripts');
  const instancesDir = path.join(tmpDir, 'instances');
  const reviewDir = path.join(tmpDir, 'review');
  const logDir = path.join(tmpDir, 'logs');
  const pipelineDir = path.join(tmpDir, 'pipeline');

  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.mkdirSync(reviewDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(pipelineDir, { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'review'), { recursive: true });

  // Create a fake critical-review-pick.js that reads from a config file
  const stubPicker = `
    const fs = require('fs');
    const path = require('path');
    const configPath = path.join(process.argv[2] || '/tmp', 'picker-config.json');
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      process.exit(1);
    }
    if (config.shouldFail) {
      process.exit(1);
    }
    if (config.result) {
      process.stdout.write(config.result);
      process.exit(0);
    }
    process.exit(1);
  `;
  fs.writeFileSync(path.join(srcDir, 'critical-review-pick.js'), stubPicker);

  // Create a fake pool-projects.js that reads from a config file
  const stubPoolProjects = `
    const fs = require('fs');
    const path = require('path');
    const cmd = process.argv[2];
    const instancesDir = process.env.AGENT_MANAGER_INSTANCES_DIR || '/tmp';
    const configPath = path.join(instancesDir, 'pool-config.json');
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      process.exit(0);
    }
    if (cmd === '--premium-projects') {
      const projects = config.premiumProjects || [];
      projects.forEach(p => process.stdout.write(p + '\\n'));
    }
    process.exit(0);
  `;
  fs.writeFileSync(path.join(srcDir, 'pool-projects.js'), stubPoolProjects);

  return {
    tmpDir,
    srcDir,
    scriptsDir,
    instancesDir,
    reviewDir,
    logDir,
    pipelineDir,
  };
}

function runUrgentElsewhere(stubs, config) {
  // Write the test config
  fs.writeFileSync(
    path.join(stubs.pipelineDir, 'picker-config.json'),
    JSON.stringify(config.picker || {})
  );
  fs.writeFileSync(
    path.join(stubs.instancesDir, 'pool-config.json'),
    JSON.stringify(config.pool || {})
  );

  // Build the test script
  const testScript = `
    set -u
    SCRIPT_DIR="${stubs.scriptsDir}"
    PACKAGE_SRC_DIR="${stubs.srcDir}"
    INSTANCES_DIR="${stubs.instancesDir}"
    PIPELINE_DIR="${stubs.pipelineDir}"
    LOG_FILE="${stubs.logDir}/test.log"
    INSTANCE_ID="test-instance"
    export AGENT_MANAGER_INSTANCES_DIR="${stubs.instancesDir}"

    # Source the function
    ${FN}

    # Run the function
    urgent_review_elsewhere
    echo "EXIT_CODE: $?"
  `;

  const result = spawnSync('bash', ['-c', testScript], {
    encoding: 'utf8',
    timeout: 10000,
  });

  return result;
}

test('a critical draft in another project returns 0 (urgent review)', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: false,
        result: `${stubs.tmpDir}-other\tHUB0001-01-critical.json`,
      },
      pool: {},
    };

    const result = runUrgentElsewhere(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /EXIT_CODE: 0/, 'should return 0 when another project has critical');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('a premium draft in another project returns 0 (urgent review)', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: true,
        result: '',
      },
      pool: {
        premiumProjects: ['other-project'],
      },
    };

    const result = runUrgentElsewhere(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /EXIT_CODE: 0/, 'should return 0 when another project has premium');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('no critical or premium draft in other projects returns 1 (home list continues)', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: true,
        result: '',
      },
      pool: {
        premiumProjects: [],
      },
    };

    const result = runUrgentElsewhere(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /EXIT_CODE: 1/, 'should return 1 when no urgent work elsewhere');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('a failed critical-review-pick.js lookup returns 1 (home list continues)', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: true,
        result: '',
      },
      pool: {
        premiumProjects: [],
      },
    };

    const result = runUrgentElsewhere(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /EXIT_CODE: 1/, 'should return 1 when lookup fails');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('a failed pool-projects.js lookup returns 1 (home list continues)', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: true,
        result: '',
      },
      pool: {
        // Simulate pool-projects.js failing by not writing a config file
      },
    };
    // Delete the config file to simulate failure
    try {
      fs.unlinkSync(path.join(stubs.instancesDir, 'pool-config.json'));
    } catch (e) {
      // Ignore
    }

    const result = runUrgentElsewhere(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /EXIT_CODE: 1/, 'should return 1 when pool-projects.js fails');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});
