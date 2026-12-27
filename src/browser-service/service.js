'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const { mkdir } = require('node:fs/promises');
const { notify } = require('../notify.js');
const { createJobQueue } = require('./job-queue.js');
const { createExtensionLink } = require('./extension-link.js');
const { appendJobEvent } = require('./job-log.js');

/**
 * Browser service: receives jobs via HTTP, validates them against allowlists,
 * executes them in a browser extension, and returns results.
 *
 * Jobs hold a single lease in FIFO order: a job waits until the previous job
 * releases the lease before its commands are sent to the extension.
 *
 * @param {Object} config
 * @param {string} [config.host='127.0.0.1'] - Bind address (must be 127.0.0.1)
 * @param {number} config.port - Port for the HTTP job API; the extension link listens on port + 1
 * @param {string} config.logDir - Directory for per-job JSONL logs
 * @param {string[]} config.allowedUrls - Allowed origins for navigate steps
 * @param {string[]} config.mayPress - Allowed kinds for press steps
 * @param {Function} [config.onOwnerAlert] - Called when a job waits for the extension to connect
 * @returns {Promise<http.Server>} The listening server
 */
async function startBrowserService({ host = '127.0.0.1', port, logDir, allowedUrls = [], mayPress = [], onOwnerAlert }) {
  if (host !== '127.0.0.1') {
    throw new Error('browser-service: host must be 127.0.0.1');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('browser-service: port must be an integer 0-65535');
  }
  if (typeof logDir !== 'string' || logDir.length === 0) {
    throw new TypeError('logDir must be a non-empty string');
  }

  await mkdir(logDir, { recursive: true });

  const queue = createJobQueue();
  const extension = createExtensionLink({ host: '127.0.0.1', port: port + 1 });
  await extension.listen();

  function validateJob(job) {
    const errors = [];
    const refusals = [];
    const refuse = (reason, step) => {
      errors.push(reason);
      refusals.push({ type: 'refusal', reason, step });
    };

    for (const step of job.steps || []) {
      if (step.type === 'navigate') {
        const url = step.url;
        if (typeof url !== 'string') {
          refuse('navigate step missing url', step);
          continue;
        }
        let parsed;
        try {
          parsed = new URL(url);
        } catch (e) {
          refuse(`invalid navigate url: ${url}`, step);
          continue;
        }
        if (parsed.username !== '' || parsed.password !== '') {
          console.error(`browser-service: refused navigate to ${url} (URL credentials are not allowed)`);
          refuse(`navigate to ${url} not allowed: URL credentials`, step);
        } else if (!allowedUrls.includes(parsed.origin)) {
          console.error(`browser-service: refused navigate to ${url} (not in allowedUrls)`);
          refuse(`navigate to ${url} not allowed`, step);
        }
      } else if (step.type === 'press') {
        const kind = step.kind;
        if (typeof kind !== 'string') {
          refuse('press step missing kind', step);
          continue;
        }
        if (!mayPress.includes(kind)) {
          console.error(`browser-service: refused press kind ${kind} (not in mayPress)`);
          refuse(`press kind ${kind} not allowed`, step);
        }
      }
    }

    return errors.length === 0
      ? { valid: true }
      : { valid: false, reason: errors.join('; '), refusals };
  }

  // Resolves with the job once it holds the lease. The queue emits 'leased' on
  // every grant, so a job that is not first waits here until the holder releases.
  function waitForLease(jobId) {
    return new Promise((resolve) => {
      const onLeased = (granted) => {
        if (granted.jobId !== jobId) return;
        queue.events.removeListener('leased', onLeased);
        resolve(granted);
      };
      queue.events.on('leased', onLeased);
      queue.acquire();
    });
  }

  function handleJobRequest(req, res) {
    if (req.method !== 'POST' || req.url !== '/jobs') {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      let job;
      try {
        job = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid JSON' }));
        return;
      }

      const validation = validateJob(job);
      if (!validation.valid) {
        try {
          for (const refusal of validation.refusals) {
            appendJobEvent(logDir, job.jobId, refusal);
          }
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `${validation.reason}; refusal not logged: ${e.message}` }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: validation.reason }));
        return;
      }

      try {
        queue.submit(job);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
        return;
      }
      const leased = await waitForLease(job.jobId);

      let stopWatching = () => {};
      const waitReady = new Promise((resolve) => {
        if (extension.isConnected()) {
          resolve();
          return;
        }

        const onConnected = () => resolve();
        extension.on('connected', onConnected);
        stopWatching = () => extension.removeListener('connected', onConnected);

        const alert = { level: 'urgent', key: 'browser-waiting', title: 'waiting for the browser' };
        if (onOwnerAlert) {
          onOwnerAlert(alert);
        } else {
          notify(alert).catch(() => { /* ignore */ });
        }
      });

      try {
        await waitReady;
        stopWatching();

        const results = [];
        for (const step of leased.steps) {
          appendJobEvent(logDir, leased.jobId, { type: 'command', step });
          const result = await extension.send(step);
          results.push(result);
          appendJobEvent(logDir, leased.jobId, { type: 'result', step, result });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobId: leased.jobId, results }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
      } finally {
        queue.release(leased.jobId);
      }
    });
  }

  const server = http.createServer(handleJobRequest);
  server.on('close', () => extension.close());

  return new Promise((resolve, reject) => {
    const onFail = (err) => {
      server.removeListener('error', onFail);
      server.close();
      extension.close();
      reject(err);
    };
    server.once('error', onFail);
    server.listen(port, host, () => {
      server.removeListener('error', onFail);
      resolve(server);
    });
  });
}

module.exports = { startBrowserService };
