'use strict';

// borrow_critical_review_from_projects in scripts/review-runner.sh: at tick start, BEFORE premium reach, the daemon uses src/critical-review-pick.js to
// find the oldest unclaimed critical draft in any other registered project. If one exists elsewhere AND the home review/ holds no critical draft, one
// borrowed --once tick runs for that draft. A home critical draft still wins the tie. Reuses the picker; does not write a second rule for what is critical.
// Failure states (failed lookup, empty lookup, home holds a critical draft, borrowed tick reviewed nothing) leave the tick as it is today (no borrow).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'review-runner.sh'), 'utf8');
const START = SRC.indexOf('borrow_critical_review_from_projects() {');
const END = SRC.indexOf('\n}\n', START) + 3;
assert.ok(START > 0 && END > START, 'borrow_critical_review_from_projects found in review-runner.sh');
const FN = SRC.slice(START, END);

// Build a stub environment for testing. Creates temporary directories and stub scripts that simulate:
// - src/critical-review-pick.js: returns a fixed result (or fails)
// - src/pool-projects.js: returns fixed env args
// - scripts/review-runner.sh (child): records what it was called with
function setupStubs() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-runner-test-'));
  
  // Create stub directories
  const srcDir = path.join(tmpDir, 'src');
  const scriptsDir = path.join(tmpDir, 'scripts');
  const instancesDir = path.join(tmpDir, 'instances');
  const reviewDir = path.join(tmpDir, 'review');
  const logDir = path.join(tmpDir, 'logs');
  
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.mkdirSync(reviewDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  
  // Create stub critical-review-pick.js
  // Args: homePipelineDir homeInstancesDir
  // Returns: "pipelineDir\tfileName" on success, exits 1 on failure
  const stubPicker = `
    const fs = require('fs');
    const path = require('path');
    
    // Read the test config to determine what to return
    const configPath = path.join(process.argv[2] || '/tmp', 'picker-config.json');
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      // No config, return nothing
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
  
  // Create stub pool-projects.js
  // Args: --env-args <project> <instancesDir>
  // Returns: env args for the project
  const stubPoolProjects = `
    const fs = require('fs');
    const path = require('path');
    
    const cmd = process.argv[2];
    const project = process.argv[3];
    const instancesDir = process.argv[4];
    
    // Read the test config to determine what to return
    const configPath = path.join(instancesDir, 'pool-config.json');
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      // No config, return nothing
      process.exit(0);
    }
    
    if (cmd === '--env-args') {
      const envArgs = config.envArgs || [];
      envArgs.forEach(arg => process.stdout.write(arg + '\\n'));
    }
    
    process.exit(0);
  `;
  fs.writeFileSync(path.join(srcDir, 'pool-projects.js'), stubPoolProjects);
  
  // Create stub review-runner.sh (child)
  // Records what it was called with
  const stubChild = `
    #!/usr/bin/env bash
    echo "CHILD_CALLED: $1 $2 $3" >&2
    # Return 10 to indicate success (reviewed something)
    exit 10
  `;
  fs.writeFileSync(path.join(scriptsDir, 'review-runner.sh'), stubChild);
  fs.chmodSync(path.join(scriptsDir, 'review-runner.sh'), 0o755);
  
  return {
    tmpDir,
    srcDir,
    scriptsDir,
    instancesDir,
    reviewDir,
    logDir,
  };
}

function runBorrowCritical(stubs, config) {
  // Write the test config
  fs.writeFileSync(
    path.join(stubs.tmpDir, 'picker-config.json'),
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
    PIPELINE_DIR="${stubs.tmpDir}"
    LOG_FILE="${stubs.logDir}/test.log"
    INSTANCE_ID="test-instance"
    
    # Source the function
    ${FN}
    
    # Run the function
    borrow_critical_review_from_projects
    echo "EXIT_CODE: $?"
  `;
  
  const result = spawnSync('bash', ['-c', testScript], {
    encoding: 'utf8',
    timeout: 10000,
  });
  
  return result;
}

test('a critical draft in another project is reviewed before a home premium one', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: false,
        result: `${stubs.tmpDir}-other\tHUB0001-01-critical.json`,
      },
      pool: {
        envArgs: ['OTHER_VAR=other-value'],
      },
    };
    
    const result = runBorrowCritical(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    
    // Check that the child was called (borrow happened)
    assert.match(result.stderr, /CHILD_CALLED:/, 'borrow should have been made');
    assert.match(result.stdout, /EXIT_CODE: 0/, 'should return 0 on success');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('a home critical draft goes first over a borrowed critical draft', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: false,
        result: `${stubs.tmpDir}\tHUB0001-01-home-critical.json`,
      },
      pool: {
        envArgs: ['OTHER_VAR=other-value'],
      },
    };
    
    const result = runBorrowCritical(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    
    // Check that the child was NOT called (no borrow because home has critical)
    assert.doesNotMatch(result.stderr, /CHILD_CALLED:/, 'borrow should NOT have been made when home has critical');
    assert.match(result.stdout, /EXIT_CODE: 1/, 'should return 1 when home has critical');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('no critical draft anywhere leaves the ordering as today (premium-first)', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: true,
        result: '',
      },
      pool: {
        envArgs: ['OTHER_VAR=other-value'],
      },
    };
    
    const result = runBorrowCritical(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    
    // Check that the child was NOT called (no borrow because no critical found)
    assert.doesNotMatch(result.stderr, /CHILD_CALLED:/, 'borrow should NOT have been made when no critical found');
    assert.match(result.stdout, /EXIT_CODE: 1/, 'should return 1 when no critical found');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});

test('a failed lookup leaves the ordering as today', () => {
  const stubs = setupStubs();
  try {
    const config = {
      picker: {
        shouldFail: true,
        result: '',
      },
      pool: {
        envArgs: ['OTHER_VAR=other-value'],
      },
    };
    
    const result = runBorrowCritical(stubs, config);
    assert.strictEqual(result.status, 0, result.stderr);
    
    // Check that the child was NOT called (no borrow because lookup failed)
    assert.doesNotMatch(result.stderr, /CHILD_CALLED:/, 'borrow should NOT have been made when lookup failed');
    assert.match(result.stdout, /EXIT_CODE: 1/, 'should return 1 when lookup failed');
  } finally {
    fs.rmSync(stubs.tmpDir, { recursive: true, force: true });
  }
});
