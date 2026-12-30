// Which addresses the browser may connect to (byte5ai/palaia-browser#24).
//
// The browser runs beside the owner's other services, so a web page must not
// use it to reach them. route-proxy.cjs asks here before every connection:
// public internet addresses are open, everything else is closed unless the
// owner entered it in the setting `private_addresses`. An entry is a host name
// (its subdomains included), an IP address or a range such as 192.168.1.0/24.
//
// The add-on's own ports are never open, whatever the setting says: whoever
// reaches Chromium's DevTools or the screen controls the browser.
//
// No network access here; smoke/addresses.test.cjs covers this file.
'use strict';

const net = require('node:net');

/** The setting's title in palaia's install form, named in every refusal. */
const SETTING = 'Private addresses the browser may open';

// Not public (IANA special-purpose registries).
const CLOSED_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
];
// Only 2000::/3 is public at all; these parts of it are not. 2001::/23 holds
// Teredo and 2002::/16 is 6to4: both wrap an IPv4 address.
const PUBLIC_V6 = '2000::/3';
const CLOSED_V6 = ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'];
// Reached only through an entry that is an address or a range, never through a
// host name: a name's answer can change, and cloud servers hand out their
// credentials on a link-local address.
const SPECIAL = ['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '::/127', 'fe80::/10'];

function rangeList(ranges) {
  const list = new net.BlockList();
  for (const range of ranges) {
    const [address, bits] = range.split('/');
    list.addSubnet(address, Number(bits), net.isIPv6(address) ? 'ipv6' : 'ipv4');
  }
  return list;
}
const closedV4 = rangeList(CLOSED_V4);
const publicV6 = rangeList([PUBLIC_V6]);
const closedV6 = rangeList(CLOSED_V6);
const special = rangeList(SPECIAL);

/** The eight groups of an IPv6 address, dotted endings included. */
function groupsOf(address) {
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const part = (text) => (text ? text.split(':').map((group) => parseInt(group, 16)) : []);
  if (tail === undefined) return part(head);
  const [h, t] = [part(head), part(tail)];
  return [...h, ...Array(8 - h.length - t.length).fill(0), ...t];
}

/**
 * The address a connection really ends at: an IPv4 address inside an IPv6 one
 * (::ffff:0:0/96 mapped, 64:ff9b::/96 NAT64) counts as that IPv4 address.
 */
function plain(address) {
  const bare = address.split('%')[0];
  if (net.isIPv4(bare)) return bare;
  const g = groupsOf(bare);
  const middleEmpty = g[2] === 0 && g[3] === 0 && g[4] === 0;
  const mapped = g[0] === 0 && g[1] === 0 && middleEmpty && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && middleEmpty && g[5] === 0;
  if (mapped || nat64) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  return bare;
}

const within = (list, address) => list.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');

function isPublic(address) {
  const real = plain(address);
  if (net.isIPv4(real)) return !within(closedV4, real);
  return within(publicV6, real) && !within(closedV6, real);
}

const HOST_NAME = /^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

/** Reads the setting. Throws an Error that names the entry it cannot read. */
function parseExceptions(text) {
  const names = [];
  const ranges = [];
  for (const typed of text.split(/[\s,]+/).filter(Boolean)) {
    const wrong = () => new Error(
      `private_addresses: '${typed}' is not a host name, an IP address or a range such as nas.example.com, 192.168.1.20 or 192.168.1.0/24`,
    );
    const [address, bits, more] = typed.replace(/^\[(.*)\]$/, '$1').split('/');
    if (net.isIP(address)) {
      const most = net.isIPv4(address) ? 32 : 128;
      if (more !== undefined || (bits !== undefined && !/^\d{1,3}$/.test(bits)) || Number(bits ?? most) > most) throw wrong();
      ranges.push(`${address}/${bits ?? most}`);
      continue;
    }
    const name = typed.toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    // A last part of digits only is a mistyped address, never a name.
    if (name.length > 253 || !HOST_NAME.test(name) || /(^|\.)\d+$/.test(name)) throw wrong();
    names.push(name);
  }
  const list = rangeList(ranges);
  return {
    count: names.length + ranges.length,
    /** The owner entered this host name, or a domain above it. */
    hasName: (host) => names.some((name) => host === name || host.endsWith(`.${name}`)),
    hasAddress: (address) => within(list, plain(address)),
  };
}

/**
 * What the browser finds at `address` on `port`: 'open', 'private' (closed until
 * the owner enters it) or 'own' (the add-on itself, always closed). `own` tells
 * whether an address belongs to this container, `ownPorts` are the ports it
 * serves itself.
 */
function verdict({ address, port, named, exceptions, own, ownPorts }) {
  const real = plain(address);
  if (ownPorts.has(port) && (own(real) || within(special, real))) return 'own';
  if (own(real) || within(special, real)) return exceptions.hasAddress(address) ? 'open' : 'private';
  return isPublic(address) || named || exceptions.hasAddress(address) ? 'open' : 'private';
}

/** localhost and names below it always mean this machine; nobody looks them up. */
const isLocalhost = (host) => host === 'localhost' || host.endsWith('.localhost');

module.exports = { SETTING, isLocalhost, isPublic, parseExceptions, plain, verdict };
