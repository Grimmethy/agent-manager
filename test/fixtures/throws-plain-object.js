'use strict';
// Fixture: throws a plain object (not an Error) while loading. Used by src/scoped-test-runner.load-error.test.js.
throw { code: 'E_PLAIN', detail: 'plain' };
