'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyPeer, parseEstabSockets, countSiteSockets } = require('./site-traffic-monitor.js');

test('classifyPeer: loopback, tailnet, lan, other', () => {
  const cases = {
    '127.0.0.1': 'loopback',
    '127.5.6.7': 'loopback',
    '::1': 'loopback',
    '0:0:0:0:0:0:0:1': 'loopback',
    '::ffff:127.0.0.1': 'loopback',
    '[::1]': 'loopback',
    '100.64.0.0': 'tailnet',
    '100.127.255.255': 'tailnet',
    '100.63.255.255': 'other',
    '100.128.0.0': 'other',
    '192.168.1.5': 'lan',
    '10.0.0.1': 'lan',
    '172.16.0.1': 'lan',
    '172.31.255.255': 'lan',
    '172.32.0.1': 'other',
    'fd00::1': 'lan',
    'fe80::1%eth0': 'lan',
    '[fe80::1%eth0]': 'lan',
    '2001:db8::1': 'other',
    '8.8.8.8': 'other',
    'not-an-ip': 'other',
    '': 'other',
  };
  for (const [ip, want] of Object.entries(cases)) {
    assert.equal(classifyPeer(ip), want, ip);
  }
});

const SS = [
  'ESTAB 0 0 127.0.0.1:8080 127.0.0.1:44000',
  'ESTAB 0 0 [::ffff:10.0.0.2]:3002 [::ffff:127.0.0.1]:52000',
  'ESTAB 0 0 [::1]:8080 [::1]:51234',
  'ESTAB 0 0 100.101.1.2:8080 100.64.3.4:50000',
  'TIME-WAIT 0 0 127.0.0.1:8080 127.0.0.1:44001',
  'ESTAB 0 0 192.168.1.9:3010 192.168.1.20:40000',
  'LISTEN 0 511 0.0.0.0:8080 0.0.0.0:*',
  'garbage',
].join('\n');

test('parseEstabSockets: returns only ESTAB rows with peer, local and class', () => {
  assert.deepEqual(parseEstabSockets(SS), [
    { peer: '127.0.0.1:44000', local: 8080, class: 'loopback' },
    { peer: '[::ffff:127.0.0.1]:52000', local: 3002, class: 'loopback' },
    { peer: '[::1]:51234', local: 8080, class: 'loopback' },
    { peer: '100.64.3.4:50000', local: 8080, class: 'tailnet' },
    { peer: '192.168.1.20:40000', local: 3010, class: 'lan' },
  ]);
});

test('parseEstabSockets: empty input gives an empty list', () => {
  assert.deepEqual(parseEstabSockets(''), []);
  assert.deepEqual(parseEstabSockets(undefined), []);
});

test('countSiteSockets regression: same count as before the change', () => {
  // ESTAB on 8080 (x1 loopback), ESTAB on 3002 ([::ffff:127] loopback), ESTAB on 8080 tailnet, ESTAB on 3010 lan, TIME-WAIT loopback (skipped), TIME-WAIT lan.
  const fixture = [
    'ESTAB 0 0 127.0.0.1:8080 127.0.0.1:44000',
    'ESTAB 0 0 [::ffff:10.0.0.2]:3002 [::ffff:127.0.0.1]:52000',
    'ESTAB 0 0 100.101.1.2:8080 100.64.3.4:50000',
    'ESTAB 0 0 192.168.1.9:3010 192.168.1.20:40000',
    'TIME-WAIT 0 0 127.0.0.1:8080 127.0.0.1:44001',
    'TIME-WAIT 0 0 127.0.0.1:8080 192.168.1.20:40001',
  ].join('\n');
  assert.equal(countSiteSockets(fixture), 5);
  assert.equal(countSiteSockets(fixture, { ignoreLoopbackEstab: true }), 3);
});
