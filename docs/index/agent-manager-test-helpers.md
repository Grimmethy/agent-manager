# agent-manager: test/helpers/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `test/helpers/fake-clock.js` -- A JavaScript test helper that provides a fake clock with now(), advance(ms), and a scheduleOnce() scheduler, where callbacks fire only when the test calls advance().
- `test/helpers/pin-timezone.js` -- Provides a test helper that pins process.env.TZ to a chosen timezone (default UTC) before each test and restores the original value afterward.
- `test/helpers/stub-host.js` -- A JavaScript test helper, stubHost.js, that returns a host object whose capabilities (callModel, queueWrite, fileApply) throw "unexpected call" errors unless a test overrides them, and that includes an in-memory output buffer for worker and reviewer output.
<!-- wiki-index:end -->
