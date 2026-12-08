'use strict';

// Health probe for the Ollama review service. Returns true if the service is reachable via
// /api/tags, false otherwise. Never throws -- always returns a boolean.
//
// Used before retrying a review call classified as infra-outage, so we don't burn requeue
// rounds on a service that's still down. The probe is cheap (one HTTP GET) and fast (short
// timeout).
//
// The probe is NOT a substitute for the classifier: it only tells us "is Ollama up?", not
// "is this specific error transient?". It's a guard on the retry path.

const http = require('http');
const https = require('https');

function probeOllama({ host = '127.0.0.1', port = 11434, timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const url = `http://${host}:${port}/api/tags`;
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      // Any 2xx response means the service is reachable. We don't care about the body.
      if (res.statusCode >= 200 && res.statusCode < 300) {
        resolve(true);
      } else {
        resolve(false);
      }
      res.resume(); // drain the response
    });
    req.on('error', () => {
      resolve(false);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

module.exports = { probeOllama };
