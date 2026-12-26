'use strict';

// Elects one stream holder per origin using navigator.locks. This module does not fetch,
// render, or set any timer. The holder opens the EventSource and forwards each message on
// a BroadcastChannel; every other tab only listens and never posts.

const STREAM_PATH = '/stream';

function electStreamHolder({ locks, channel, origin, onHolder }) {
  if (!locks || typeof locks.request !== 'function') {
    return { holder: false, reason: 'no-locks' };
  }

  let holder = false;
  const result = {
    get holder() {
      return holder;
    },
  };

  if (channel) {
    // Listen-only for non-holders; the holder also receives but has no consumer in this step.
    channel.onmessage = () => {};
  }

  locks.request('dashboard-stream:' + origin, { ifAvailable: false }, () => {
    holder = true;
    if (typeof onHolder === 'function') onHolder();
    const es = new EventSource(origin + STREAM_PATH);
    es.onmessage = (ev) => {
      if (holder) channel.postMessage(ev.data);
    };
    // Never settles, so the lock is held for the life of the tab.
    return new Promise(() => {});
  });

  return result;
}

const api = { electStreamHolder };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (typeof window !== 'undefined') {
  window.electStreamHolder = electStreamHolder;
}
