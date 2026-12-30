// Which addresses are public, and what the setting opens (addresses.cjs).
// Run with `node --test smoke/`.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { isPublic, parseExceptions, verdict } = require('../addresses.cjs');

const own = (address) => address === '172.18.0.5';
const ownPorts = new Set([8931, 9222]);
const may = (address, { setting = '', named = false, port = 443 } = {}) =>
  verdict({ address, port, named, exceptions: parseExceptions(setting), own, ownPorts }) === 'open';

test('public addresses are open', () => {
  for (const address of ['1.1.1.1', '93.184.215.14', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1',
    '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:1.1.1.1', '64:ff9b::101:101']) {
    assert.equal(isPublic(address), true, address);
    assert.equal(may(address), true, address);
  }
});

test('every other address is closed', () => {
  for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.8.8.8',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.168.1.1', '198.18.0.1', '224.0.0.1',
    '255.255.255.255', '::', '::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::10.0.0.1', '64:ff9b::a00:1',
    '64:ff9b:1::1', '2001::1', '2001:db8::1', '2002:a00:1::', 'fc00::1', 'fd7a:115c:a1e0::1', 'fe80::1',
    'fe80::1%eth0', 'fec0::1', 'ff02::1']) {
    assert.equal(isPublic(address), false, address);
    assert.equal(may(address), false, address);
  }
});

test('an entry opens its address or range and nothing beside it', () => {
  const setting = '192.168.1.0/24, 10.0.0.7\nfd00:1::/32';
  for (const address of ['192.168.1.20', '10.0.0.7', '::ffff:10.0.0.7', 'fd00:1::5']) assert.equal(may(address, { setting }), true, address);
  for (const address of ['192.168.2.1', '10.0.0.8', 'fd00:2::5', '127.0.0.1']) assert.equal(may(address, { setting }), false, address);
});

test('a host name opens itself and its subdomains, but not this machine or a link-local address', () => {
  const names = parseExceptions('NAS.example.com, *.home.example.net., printer');
  for (const host of ['nas.example.com', 'a.nas.example.com', 'home.example.net', 'printer']) assert.equal(names.hasName(host), true, host);
  for (const host of ['example.com', 'xnas.example.com', 'printer.example.com']) assert.equal(names.hasName(host), false, host);
  assert.equal(may('10.0.0.1', { named: true }), true);
  for (const address of ['127.0.0.1', '::1', '169.254.169.254', 'fe80::1', '172.18.0.5']) assert.equal(may(address, { named: true }), false, address);
});

test("the add-on's own ports stay closed whatever the setting says", () => {
  const setting = '0.0.0.0/0, ::/0';
  for (const address of ['127.0.0.1', '127.0.0.2', '::1', '0.0.0.0', '172.18.0.5', '::ffff:172.18.0.5']) {
    const seen = verdict({ address, port: 9222, named: true, exceptions: parseExceptions(setting), own, ownPorts });
    assert.equal(seen, 'own', address);
    assert.equal(may(address, { setting, port: 8080 }), true, address);
  }
});

test('an entry that cannot be read is named', () => {
  for (const entry of ['192.168.1', '192.168.1.0/33', '10.0.0.0/8/8', '10.0.0.0/', 'http://nas', 'nas:5000', '-x', '300.1.1.1', 'fd00::/129']) {
    assert.throws(() => parseExceptions(entry), (error) => error.message.includes(`'${entry}'`), entry);
  }
});
