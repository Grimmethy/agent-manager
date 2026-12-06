// Injectable web-tool seams for feature search (HUB1278 piece 1/5).
// defaultWebSearch and defaultWebFetch refuse until the real SearXNG search and
// read-only fetch implementations land in later pieces of HUB1278. Inject a stub in tests.

function refuseUnderTest(what) {
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error(`web tools not installed (${what} under node --test; inject a stub)`);
  }
}

function defaultWebSearch() {
  refuseUnderTest('search');
  throw new Error('web tools not installed');
}

function defaultWebFetch() {
  refuseUnderTest('fetch');
  throw new Error('web tools not installed');
}

module.exports = { defaultWebSearch, defaultWebFetch };
