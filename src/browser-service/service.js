'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const fs = require('node:fs/promises');
const { mkdir } = require('node:fs/promises');
const { notify } = require('../notify.js');
const { createJobQueue } = require('./job-queue.js');
const { createExtensionLink } = require('./extension-link.js');
const { appendJobEvent } = require('./job-log.js');

/**
 * Browser service: receives jobs via HTTP, validates them against allowlists,
 * executes them in a browser extension, and returns results.
 *
 * @param {Object} config
 * @param {string} [config.host='127.0.0.1'] - Bind address (must be 127.0.0.1)
 * @param {number} config.port - Port to listen on
 * @param {string} config.logDir - Directory for per-job JSONL logs
 * @param {string[]} config.allowedUrls - Allowed origins for navigate steps
 * @param {string[]} config.mayPress - Allowed kinds for press steps
 * @param {Function} [config.onOwnerAlert] - Called once when extension is not connected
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

  function validateJob(job) {
    const errors = [];

    for (const step of job.steps || []) {
      if (step.type === 'navigate') {
        const url = step.url;
        if (typeof url !== 'string') {
          errors.push('navigate step missing url');
          continue;
        }
        let parsed;
        try {
          parsed = new URL(url);
        } catch (e) {
          errors.push(`invalid navigate url: ${url}`);
          continue;
        }
        if (!allowedUrls.includes(parsed.origin)) {
          console.error(`browser-service: refused navigate to ${url} (not in allowedUrls)`);
          errors.push(`navigate to ${url} not allowed`);
        }
      } else if (step.type === 'press') {
        const kind = step.kind;
        if (typeof kind !== 'string') {
          errors.push('press step missing kind');
          continue;
        }
        if (!mayPress.includes(kind)) {
          console.error(`browser-service: refused press kind ${kind} (not in mayPress)`);
          errors.push(`press kind ${kind} not allowed`);
        }
      }
    }

    return errors.length === 0 ? { valid: true } : { valid: false, reason: errors.join('; ') };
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
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: validation.reason }));
        return;
      }

      queue.submit(job);
      const leased = queue.acquire();

      if (!leased) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'queue error' }));
        return;
      }

      let extensionReady = false;
      let alerted = false;
      let stopWatching;

      const waitReady = new Promise((resolve) => {
        if (extension.isConnected()) {
          extensionReady = true;
          resolve();
          return;
        }

        stopWatching = extension.on('connected', () => {
          extensionReady = true;
          resolve();
        });

        if (!alerted && onOwnerAlert) {
          alerted = true;
          onOwnerAlert({ level: 'urgent', key: 'browser-waiting', title: 'waiting for the browser' });
        } else if (!alerted) {
          alerted = true;
          notify({ level: 'urgent', key: 'browser-waiting', title: 'waiting for the browser' }).catch(() => { /* ignore */ });
        }
      });

      try {
        await waitReady;
        if (stopWatching) stopWatching();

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

  return new Promise((resolve, reject) => {
    const onFail = (err) => {
      server.removeListener('error', onFail);
      server.close();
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
