// The browser's only way out, on every route (byte5ai/palaia-browser#9, #24).
//
// Chromium is told (by managed policy) to send every request to this proxy on
// 127.0.0.1 and is unable to look up any name itself (--host-resolver-rules).
//
// Which addresses: a page must not use the browser to reach the owner's other
// services, so only public internet addresses are connected to, plus what the
// owner entered in PRIVATE_ADDRESSES (addresses.cjs). This process looks a
// name up itself, checks the answer and connects to exactly the address it
// checked, so a name whose answer changes gains nothing. Redirects, frames,
// downloads and WebSockets are new requests to this proxy and checked alike.
//
// Which way: ROUTE_UPSTREAM names it, and nothing leaves any other way:
//
//   empty                               this server's own connection
//   ROUTE_UPSTREAM=socks5://host:port   a SOCKS5 proxy
//   ROUTE_UPSTREAM=http://host:port     an HTTP proxy: CONNECT, also for plain
//                                       http, because only a tunnel ends at the
//                                       checked address
//
// On a route, names are looked up through the route as well (DNS over HTTPS at
// a public resolver), never at this server's DNS. A name the owner entered in
// PRIVATE_ADDRESSES goes to the route as a name, since often only the network
// behind the route knows it.
//
// For a Tailscale exit node the entrypoint points ROUTE_UPSTREAM at the local
// tailscaled's SOCKS5 server and sets ROUTE_TAILSCALE_SOCKET; requests are then
// only passed on while tailscaled reports the exit node online, so nothing
// leaves the container through tailscaled's own direct path.
//
// Credentials (ROUTE_USERNAME, ROUTE_PASSWORD) are used only towards the
// route; they are never logged, never written to the status file and never
// shown to Chromium, so no proxy sign-in dialog ever appears on the screen.
//
// With ROUTE_ALLOWED (domain names separated by spaces) only those sites and
// their subdomains are passed on; everything else, IP addresses included, is
// refused here as well as by Chromium's own policy.
//
// If the route is down, a request fails with a plain message instead of
// leaving directly. The state of the route is written to ROUTE_STATUS_FILE as
// one JSON object (route, target, state, detail, times), which the image's
// health check reports. Chromium shows no message of ours for a failed https
// request, so the latest reasons are kept in ROUTE_PROBLEMS_FILE, where
// mcp-server.cjs reads them for the AI app's answer.
'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const dns = require('node:dns');
const https = require('node:https');
const os = require('node:os');
const tls = require('node:tls');
const path = require('node:path');

const { SETTING, isLocalhost, parseExceptions, plain, verdict } = require('./addresses.cjs');

const LISTEN_HOST = '127.0.0.1';
const CONNECT_TIMEOUT_MS = 15000;
const PROBE_EVERY_MS = 30000;
const PROBE_EVERY_DOWN_MS = 5000;
// A name with several addresses: how long one may take before the next is tried.
const NEXT_ADDRESS_MS = 4000;
const MAX_ADDRESSES = 4;
const LOOKUP_TIMEOUT_MS = 6000;
// How long an answer is used again: a page opens many connections to one name.
const LOOKUP_KEEP_MS = { least: 5000, direct: 10000, most: 60000 };
const MAX_LOOKUPS_KEPT = 1000;
// Public resolvers for the lookups through a route, asked by address.
const RESOLVERS = [
  { address: '1.1.1.1', path: '/dns-query' },
  { address: '8.8.8.8', path: '/resolve' },
];
const PROBLEMS_KEPT = 50;

function log(message) {
  process.stderr.write(`[palaia-browser] route: ${message}\n`);
}

function fatal(message) {
  log(message);
  process.exit(2);
}

// ---------------------------------------------------------------- settings

const listenPort = Number(process.env.ROUTE_LISTEN_PORT);
if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
  fatal('ROUTE_LISTEN_PORT is not a port number');
}
const routeKind = process.env.ROUTE_KIND || '';
// Never assumed: a setting that got lost must not turn a route into none.
if (!['direct', 'proxy', 'tailscale'].includes(routeKind)) fatal('ROUTE_KIND must be direct, proxy or tailscale');
const direct = routeKind === 'direct';
const statusFile = process.env.ROUTE_STATUS_FILE || '';
const problemsFile = process.env.ROUTE_PROBLEMS_FILE || '';
const tailscaleSocket = process.env.ROUTE_TAILSCALE_SOCKET || '';
const routeLabel = process.env.ROUTE_LABEL || '';
const username = process.env.ROUTE_USERNAME || '';
const password = process.env.ROUTE_PASSWORD || '';
// Nothing below needs the secret in the environment any more.
delete process.env.ROUTE_PASSWORD;

const upstream = direct ? { scheme: 'direct' } : parseUpstream(process.env.ROUTE_UPSTREAM || '');
if (typeof upstream === 'string') fatal(upstream);
if (password && !username) {
  fatal('proxy_password is set but proxy_username is empty; set both, or neither');
}
if (upstream.scheme === 'socks5' && (Buffer.byteLength(username) > 255 || Buffer.byteLength(password) > 255)) {
  fatal('a SOCKS5 user name and password are at most 255 bytes each');
}
if (username.includes(':') && upstream.scheme === 'http') {
  fatal('an HTTP proxy user name cannot contain ":"');
}

// The add-on's own ports (entrypoint.sh), which no setting opens.
const ownPorts = new Set((process.env.ROUTE_OWN_PORTS || '').split(/\s+/).filter(Boolean).map(Number));
let exceptions;
try {
  exceptions = parseExceptions(process.env.PRIVATE_ADDRESSES || '');
} catch (err) {
  fatal(err.message);
}

const allowed = (process.env.ROUTE_ALLOWED || '')
  .split(/\s+/)
  .filter(Boolean)
  .map((site) => site.toLowerCase());

const proxyAuthorization = username
  ? 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
  : '';

/**
 * Reads the route's address. Returns {scheme, host, port} or a message that
 * says what is wrong with it. The address never carries credentials: those
 * belong in the password setting, which palaia keeps secret.
 */
function parseUpstream(value) {
  const text = value.trim();
  if (!text) return 'proxy_url is empty; enter the proxy, such as socks5://proxy.example.net:1080';
  let url;
  try {
    url = new URL(text);
  } catch {
    return `proxy_url '${text}' is not an address such as socks5://proxy.example.net:1080`;
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  const schemes = { socks5: 'socks5', socks5h: 'socks5', http: 'http' };
  if (!schemes[scheme]) {
    return `proxy_url must start with socks5:// or http://, not ${scheme}://`;
  }
  if (url.username || url.password) {
    // Never echo the address back: it holds the credentials.
    return 'proxy_url contains a user name or password; put them in proxy_username and proxy_password instead';
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    return 'proxy_url must be only scheme, host and port, such as socks5://proxy.example.net:1080';
  }
  if (!url.port) return `proxy_url '${text}' names no port, such as :1080`;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!host) return `proxy_url '${text}' names no host`;
  return { scheme: schemes[scheme], host, port: Number(url.port) };
}

// ------------------------------------------------------------- route state

const state = {
  route: routeKind,
  target: routeLabel,
  state: 'starting',
  detail: 'checking the route',
  checked_at: null,
  last_ok_at: null,
  last_error_at: null,
};

function writeStatus() {
  if (!statusFile) return;
  const tmp = path.join(path.dirname(statusFile), `.${path.basename(statusFile)}.${process.pid}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o644 });
    fs.renameSync(tmp, statusFile);
  } catch (err) {
    log(`cannot write the status file (${err.code || err.message})`);
  }
}

function setState(next, detail) {
  const now = new Date().toISOString();
  state.checked_at = now;
  if (next === 'reachable') state.last_ok_at = now;
  else state.last_error_at = now;
  const changed = state.state !== next || state.detail !== detail;
  state.state = next;
  state.detail = detail;
  if (changed) log(next === 'reachable' ? `reachable (${routeLabel})` : `unreachable: ${detail}`);
  writeStatus();
}

/** An error of the route itself (as opposed to a site that cannot be reached through it). */
class RouteError extends Error {}
/** The route works, but the site cannot be reached through it. */
class TargetError extends Error {}
/** The add-on's settings do not let the browser go there. */
class BlockedError extends Error {}

// ---------------------------------------------------------- connecting out

function connect(host, port, timeoutMs, failure) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(failure(`no answer within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      // Ends connections whose other side is gone; a quiet one may stay open.
      socket.setKeepAlive(true, 60000);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(failure(err.code || err.message));
    });
  });
}

function connectUpstream() {
  return connect(upstream.host, upstream.port, CONNECT_TIMEOUT_MS,
    (why) => new RouteError(`cannot connect to ${routeLabel} (${why})`));
}

/** Reads from `socket` until `enough(buffer)` returns a result other than undefined. */
function readUntil(socket, enough, what) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new RouteError(`${routeLabel} did not answer the ${what}`)), CONNECT_TIMEOUT_MS);
    function finish(err, value) {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (err) reject(err);
      else resolve(value);
    }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      let result;
      try {
        result = enough(buffer);
      } catch (err) {
        finish(err);
        return;
      }
      if (result !== undefined) {
        socket.pause();
        finish(null, result);
      }
    }
    function onError(err) {
      finish(new RouteError(`${routeLabel} broke off the ${what} (${err.code || err.message})`));
    }
    function onClose() {
      finish(new RouteError(`${routeLabel} closed the connection during the ${what}`));
    }
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.resume();
  });
}

const SOCKS_REPLIES = {
  1: 'general failure',
  2: 'not allowed by the proxy',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
};

/** SOCKS5 greeting and, if the proxy asks for it, user name and password (RFC 1928, RFC 1929). */
async function socksHandshake(socket) {
  socket.write(Buffer.from(username ? [5, 2, 0, 2] : [5, 1, 0]));
  const method = await readUntil(
    socket,
    (b) => {
      if (b.length < 2) return undefined;
      if (b[0] !== 5) throw new RouteError(`${routeLabel} is not a SOCKS5 proxy`);
      return b[1];
    },
    'SOCKS5 greeting',
  );
  if (method === 0xff) {
    throw new RouteError(
      username
        ? `${routeLabel} accepts none of the offered sign-in methods`
        : `${routeLabel} wants a user name and password`,
    );
  }
  if (method === 2) {
    if (!username) throw new RouteError(`${routeLabel} wants a user name and password`);
    const user = Buffer.from(username, 'utf8');
    const pass = Buffer.from(password, 'utf8');
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const ok = await readUntil(socket, (b) => (b.length < 2 ? undefined : b[1] === 0), 'SOCKS5 sign-in');
    if (!ok) throw new RouteError(`${routeLabel} refused the user name or password`);
  } else if (method !== 0) {
    throw new RouteError(`${routeLabel} chose an unsupported SOCKS5 method (${method})`);
  }
}

async function socksTunnel(host, port) {
  const socket = await connectUpstream();
  try {
    await socksHandshake(socket);
    let address;
    if (net.isIPv4(host)) address = Buffer.from([1, ...host.split('.').map(Number)]);
    else if (net.isIPv6(host)) address = Buffer.concat([Buffer.from([4]), ipv6Bytes(host)]);
    else {
      // The name goes to the proxy, which resolves it: no lookup here.
      const name = Buffer.from(host, 'utf8');
      if (name.length > 255) throw new TargetError('the host name is too long');
      address = Buffer.concat([Buffer.from([3, name.length]), name]);
    }
    const portBytes = Buffer.from([port >> 8, port & 0xff]);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, portBytes]));
    const rest = await readUntil(
      socket,
      (b) => {
        if (b.length < 5) return undefined;
        if (b[0] !== 5) throw new RouteError(`${routeLabel} sent a malformed SOCKS5 reply`);
        if (b[1] !== 0) throw new TargetError(`the proxy could not reach the site (${SOCKS_REPLIES[b[1]] || `code ${b[1]}`})`);
        const lengths = { 1: 4, 4: 16, 3: 1 + b[4] };
        const addrLength = lengths[b[3]];
        if (addrLength === undefined) throw new RouteError(`${routeLabel} sent a malformed SOCKS5 reply`);
        const total = 4 + addrLength + 2;
        return b.length < total ? undefined : b.subarray(total);
      },
      'SOCKS5 connect',
    );
    if (rest.length) socket.unshift(rest);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

function ipv6Bytes(host) {
  const [head, tail = ''] = host.split('::');
  const part = (s) => (s ? s.split(':') : []);
  const h = part(head);
  const t = part(tail);
  const groups = host.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2));
  return out;
}

function authority(host, port) {
  return `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
}

async function httpTunnel(host, port) {
  const socket = await connectUpstream();
  try {
    const target = authority(host, port);
    let head = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
    if (proxyAuthorization) head += `Proxy-Authorization: ${proxyAuthorization}\r\n`;
    socket.write(head + '\r\n');
    const { status, rest } = await readUntil(
      socket,
      (b) => {
        const end = b.indexOf('\r\n\r\n');
        if (end < 0) {
          if (b.length > 65536) throw new RouteError(`${routeLabel} sent an oversized reply`);
          return undefined;
        }
        const match = /^HTTP\/1\.[01] (\d{3})/.exec(b.subarray(0, end).toString('latin1'));
        if (!match) throw new RouteError(`${routeLabel} is not an HTTP proxy`);
        return { status: Number(match[1]), rest: b.subarray(end + 4) };
      },
      'CONNECT',
    );
    if (status === 407) {
      throw new RouteError(
        username ? `${routeLabel} refused the user name or password` : `${routeLabel} wants a user name and password`,
      );
    }
    if (status !== 200) throw new TargetError(`the proxy could not reach the site (HTTP ${status})`);
    if (rest.length) socket.unshift(rest);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

function tunnel(host, port) {
  return upstream.scheme === 'socks5' ? socksTunnel(host, port) : httpTunnel(host, port);
}

// ----------------------------------------------------------- looking up names

/** Asks one resolver through the route. Returns {addresses, ttl}. */
function ask(resolver, name, type) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: resolver.address,
      path: `${resolver.path}?name=${encodeURIComponent(name)}&type=${type}`,
      headers: { accept: 'application/dns-json' },
      agent: resolverAgent,
    });
    const timer = setTimeout(() => req.destroy(new TargetError('no answer')), LOOKUP_TIMEOUT_MS);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => {
      // The resolver closed the kept connection just as it was used again.
      if (req.reusedSocket && err.code === 'ECONNRESET') ask(resolver, name, type).then(resolve, reject);
      else reject(err);
    });
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const answer = JSON.parse(body);
          // 0: answered, 3: there is no such name.
          if (res.statusCode !== 200 || ![0, 3].includes(answer.Status)) throw new Error('no usable answer');
          const records = (answer.Answer || []).filter((record) => net.isIP(record.data));
          resolve({ addresses: records.map((record) => record.data), ttl: Math.min(...records.map((record) => record.TTL)) });
        } catch {
          reject(new TargetError('no usable answer'));
        }
      });
    });
    req.end();
  });
}

const resolverAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
resolverAgent.createConnection = ({ host }, done) => {
  tunnel(host, 443).then((socket) => {
    const secure = tls.connect({ socket, host });
    secure.once('secureConnect', () => done(null, secure));
    secure.on('error', done);
  }, done);
};

async function lookupThroughRoute(name) {
  let failure;
  for (const resolver of RESOLVERS) {
    try {
      for (const type of ['A', 'AAAA']) {
        const { addresses, ttl } = await ask(resolver, name, type);
        if (addresses.length) return { addresses, keepMs: ttl * 1000 };
      }
      return { addresses: [], keepMs: 0 };
    } catch (err) {
      if (err instanceof RouteError) throw err;
      failure = err;
    }
  }
  throw new TargetError(`the name ${name} could not be looked up through the route (${failure.message})`);
}

async function lookupHere(name) {
  try {
    const answers = await dns.promises.lookup(name, { all: true, order: 'ipv4first' });
    return { addresses: answers.map((answer) => answer.address), keepMs: LOOKUP_KEEP_MS.direct };
  } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') return { addresses: [], keepMs: 0 };
    throw new TargetError(`the name ${name} could not be looked up (${err.code || err.message})`);
  }
}

const lookups = new Map(); // name -> { answer: Promise<string[]>, until }

function lookup(name) {
  const known = lookups.get(name);
  if (known && known.until > Date.now()) return known.answer;
  const entry = { until: Infinity };
  entry.answer = (direct ? lookupHere : lookupThroughRoute)(name).then(
    ({ addresses, keepMs }) => {
      entry.until = Date.now() + (addresses.length ? Math.min(Math.max(keepMs, LOOKUP_KEEP_MS.least), LOOKUP_KEEP_MS.most) : 0);
      return addresses;
    },
    (err) => {
      entry.until = 0;
      throw err;
    },
  );
  lookups.delete(name);
  lookups.set(name, entry);
  if (lookups.size > MAX_LOOKUPS_KEPT) lookups.delete(lookups.keys().next().value);
  return entry.answer;
}

// ------------------------------------------------------ the way to a website

function isOwn(address) {
  return Object.values(os.networkInterfaces()).flat().some((entry) => plain(entry.address) === address);
}

const nameOf = (host) => host.toLowerCase().replace(/\.$/, '');

/** Whether `host` goes to the route as a name, unresolved: the owner entered it. */
function goesByName(host) {
  return !direct && !net.isIP(host) && !isLocalhost(nameOf(host)) && exceptions.hasName(nameOf(host));
}

/** The addresses of `host` the browser may connect to; throws if there is none. */
async function addressesOf(host, port) {
  const name = nameOf(host);
  let addresses;
  if (net.isIP(host)) addresses = [host];
  else if (isLocalhost(name)) addresses = ['127.0.0.1', '::1'];
  else addresses = await lookup(name);
  if (!addresses.length) {
    throw new TargetError(
      `the name ${name} does not exist on the internet` +
        (direct ? '' : `. If it belongs to the network behind the route, add it in the Browser add-on's settings under "${SETTING}"`),
    );
  }
  const named = !net.isIP(host) && exceptions.hasName(name);
  const judge = (address, byName) => verdict({ address, port, named: byName, exceptions, own: isOwn, ownPorts });
  const verdicts = addresses.map((address) => judge(address, named));
  const open = addresses.filter((_, index) => verdicts[index] === 'open');
  if (open.length) return open.slice(0, MAX_ADDRESSES);
  if (verdicts.includes('own')) {
    throw new BlockedError(`${name}:${port} belongs to the Browser add-on itself and is never opened`);
  }
  // The entry that would open it: some addresses need to be entered themselves.
  const entry = net.isIP(host) || addresses.some((address) => judge(address, true) === 'open') ? name : addresses[0];
  throw new BlockedError(
    `${name} ${net.isIP(host) ? 'is not a public internet address' : 'leads to an address that is not public'}. To let the browser open it, add ${entry} in the Browser add-on's settings under "${SETTING}"`,
  );
}

/** A connection to `host`, on the browser's route, to an address that was checked. */
async function open(host, port) {
  if (goesByName(host)) {
    // Where the name leads only the route knows, and it may lead back here.
    if (ownPorts.has(port)) {
      throw new BlockedError(
        `port ${port} of ${nameOf(host)} is closed, because the Browser add-on uses this port itself. To let the browser open it, add its IP address in the Browser add-on's settings under "${SETTING}"`,
      );
    }
    return tunnel(host, port);
  }
  const addresses = await addressesOf(host, port);
  let failure;
  for (const [index, address] of addresses.entries()) {
    try {
      if (!direct) return await tunnel(address, port);
      const last = index === addresses.length - 1;
      return await connect(address, port, last ? CONNECT_TIMEOUT_MS : NEXT_ADDRESS_MS,
        (why) => new TargetError(`${nameOf(host)} does not answer (${why})`));
    } catch (err) {
      if (err instanceof RouteError) throw err;
      failure = err;
    }
  }
  throw failure;
}

// ------------------------------------------------------------- the checks

function siteAllowed(host) {
  if (!allowed.length) return true;
  if (net.isIP(host)) return false;
  const name = host.toLowerCase().replace(/\.$/, '');
  return allowed.some((site) => name === site || name.endsWith(`.${site}`));
}

function routeOpen() {
  // Via Tailscale nothing is passed on unless tailscaled reports the exit
  // node online: without it tailscaled would dial out directly.
  if (tailscaleSocket && state.state !== 'reachable') {
    throw new RouteError(state.detail);
  }
}

const problems = [];
/** Keeps why a request failed, for the AI app's answer and the log. */
function note(host, err) {
  if (err instanceof BlockedError && !problems.some((problem) => problem.host === host && problem.text === err.message)) {
    log(`blocked: ${err.message}`);
  }
  problems.push({ host, at: Date.now(), text: err.message });
  if (problems.length > PROBLEMS_KEPT) problems.shift();
  if (!problemsFile) return;
  try {
    fs.writeFileSync(`${problemsFile}.new`, JSON.stringify(problems), { mode: 0o600 });
    fs.renameSync(`${problemsFile}.new`, problemsFile);
  } catch (writeError) {
    log(`cannot write the problems file (${writeError.code || writeError.message})`);
  }
}

function track(host, err) {
  note(host, err);
  if (err instanceof RouteError) {
    setState('unreachable', err.message);
    schedule(PROBE_EVERY_DOWN_MS);
  } else if (err instanceof TargetError && tailscaleSocket) {
    // tailscaled cannot tell a site that is down from an exit node that is
    // gone: check the exit node now.
    schedule(1000);
  }
}

function plainPage(status, title, text) {
  const body =
    '<!DOCTYPE html><meta charset="utf-8"><title>' +
    escapeHtml(title) +
    '</title><body style="font-family:sans-serif;margin:3em;max-width:40em">' +
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body>\n`;
  return { status, body };
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function refusal(host) {
  return plainPage(403, 'Blocked by the add-on settings', `The browser may not open ${host}: it is not on the list of allowed websites.`);
}

function failurePage(err) {
  if (err instanceof BlockedError) return plainPage(403, 'Blocked by the add-on settings', `${err.message}.`);
  if (err instanceof TargetError || direct) return plainPage(502, direct ? 'Site not reachable' : 'Site not reachable through the route', `${err.message}.`);
  return plainPage(502, 'Route unreachable', `The browser's route (${routeLabel}) is unreachable: ${err.message}. Nothing was sent directly.`);
}

// ---------------------------------------------------------------- serving

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function endToEnd(headers) {
  const out = {};
  const named = String(headers.connection || '')
    .split(',')
    .map((s) => s.trim().toLowerCase());
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(name) && !named.includes(name)) out[name] = value;
  }
  return out;
}

function sendPage(res, page) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  // With its own reason: a refused attempt may have left the site's behind.
  res.writeHead(page.status, http.STATUS_CODES[page.status], {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(page.body),
  });
  res.end(page.body);
}

const httpAgent = new http.Agent({ keepAlive: true, maxFreeSockets: 8 });

async function onRequest(req, res) {
  let target;
  try {
    target = new URL(req.url);
  } catch {
    target = null;
  }
  if (!target || target.protocol !== 'http:') {
    sendPage(res, plainPage(400, 'Bad request', 'This is the browser\'s route proxy; it only takes requests from the browser.'));
    return;
  }
  const host = target.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = Number(target.port || 80);
  if (!siteAllowed(host)) {
    sendPage(res, refusal(host));
    return;
  }
  try {
    routeOpen();
  } catch (err) {
    sendPage(res, failurePage(err));
    return;
  }
  const headers = endToEnd(req.headers);
  const options = { method: req.method, headers };
  const absolute = upstream.scheme === 'http' && goesByName(host);
  if (absolute) {
    // A name the owner entered goes to an HTTP proxy in absolute form (many
    // proxies refuse CONNECT to ports other than 443).
    Object.assign(options, { host: upstream.host, port: upstream.port, path: target.href, agent: httpAgent });
    if (proxyAuthorization) headers['proxy-authorization'] = proxyAuthorization;
  } else {
    let socket;
    try {
      socket = await open(host, port);
    } catch (err) {
      track(host, err);
      sendPage(res, failurePage(err));
      return;
    }
    if (res.destroyed) {
      socket.destroy();
      return;
    }
    Object.assign(options, {
      host,
      port,
      path: target.pathname + target.search,
      // Without an `agent`: any agent, `false` included, would ignore this
      // connection and open its own, to an address nobody checked.
      createConnection: () => socket,
    });
    headers.host = target.host;
  }
  const out = http.request(options, (upstreamRes) => {
    if (absolute && upstreamRes.statusCode === 407) {
      upstreamRes.resume();
      const err = new RouteError(
        username ? `${routeLabel} refused the user name or password` : `${routeLabel} wants a user name and password`,
      );
      track(host, err);
      sendPage(res, failurePage(err));
      return;
    }
    markWorking();
    try {
      res.writeHead(upstreamRes.statusCode, upstreamRes.statusMessage, endToEnd(upstreamRes.headers));
    } catch {
      // Node reads some answers that it refuses to write, such as status 099.
      out.destroy(new Error('the site sent an answer that cannot be read'));
      return;
    }
    upstreamRes.pipe(res);
    upstreamRes.on('error', () => res.destroy());
  });
  // The tunnel was paused after its handshake; the HTTP client reads from it
  // once it is attached.
  out.on('socket', (socket) => {
    socket.resume();
    if (!socket.connecting) return;
    const timer = setTimeout(() => out.destroy(new Error('timeout')), CONNECT_TIMEOUT_MS);
    for (const event of ['connect', 'close']) socket.once(event, () => clearTimeout(timer));
  });
  // The browser gave up: so does the request.
  res.on('close', () => {
    if (!res.writableFinished) out.destroy();
  });
  // Browsers ask for WebSockets through CONNECT, so nobody asked to switch.
  out.on('upgrade', (_, socket) => {
    socket.destroy();
    out.emit('error', new Error('the site answered with another protocol'));
  });
  out.on('error', (err) => {
    if (res.destroyed) return;
    const routeErr =
      absolute && !res.headersSent
        ? new RouteError(`cannot connect to ${routeLabel} (${err.code || err.message})`)
        : new TargetError(`the connection broke off (${err.code || err.message})`);
    if (!res.headersSent) {
      track(host, routeErr);
      sendPage(res, failurePage(routeErr));
    } else {
      res.destroy();
    }
  });
  req.pipe(out);
}

function markWorking() {
  if (!direct && state.state !== 'reachable' && !tailscaleSocket) setState('reachable', 'working');
}

async function onConnect(req, clientSocket, head) {
  clientSocket.on('error', () => {});
  let host;
  let port;
  try {
    const url = new URL(`http://${req.url}`);
    host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    port = Number(url.port || 80);
  } catch {
    host = '';
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    clientSocket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  if (!siteAllowed(host)) {
    clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  let socket;
  try {
    routeOpen();
    socket = await open(host, port);
  } catch (err) {
    track(host, err);
    // Chromium shows its own error page for a failed tunnel
    // (ERR_TUNNEL_CONNECTION_FAILED); the reason is in the AI app's answer and,
    // for the route and blocked addresses, in the add-on's log.
    const status = err instanceof BlockedError ? '403 Forbidden' : '502 Bad Gateway';
    clientSocket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
    return;
  }
  if (clientSocket.destroyed) {
    socket.destroy();
    return;
  }
  markWorking();
  socket.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => socket.destroy());
  // A connection that ended is not torn down here: what the browser has not
  // read yet still goes to it, then pipe() ends its side.
  socket.on('close', () => {
    if (!socket.readableEnded) clientSocket.destroy();
  });
  clientSocket.on('close', () => socket.destroy());
  clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head && head.length) socket.write(head);
  socket.pipe(clientSocket);
  clientSocket.pipe(socket);
  socket.resume();
}

// ---------------------------------------------------------------- probing

let probeTimer = null;
function schedule(ms) {
  clearTimeout(probeTimer);
  probeTimer = setTimeout(probe, ms);
  probeTimer.unref?.();
}

function localApi(method, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: tailscaleSocket, method, path, headers: { host: 'local-tailscaled.sock' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) reject(new Error(`HTTP ${res.statusCode}`));
          else {
            try {
              resolve(JSON.parse(body));
            } catch (err) {
              reject(err);
            }
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function probeTailscale() {
  let status;
  try {
    status = await localApi('GET', '/localapi/v0/status?peers=false', 5000);
  } catch (err) {
    return ['unreachable', `tailscaled does not answer (${err.code || err.message})`];
  }
  const backend = status.BackendState;
  if (backend === 'NeedsLogin') {
    return ['unreachable', 'Tailscale is not signed in: the auth key is missing, used up or expired'];
  }
  if (backend === 'NeedsMachineAuth') return ['unreachable', 'the device waits for approval in the Tailscale admin console'];
  if (backend !== 'Running') return ['unreachable', `Tailscale is not running (${backend || 'unknown state'})`];
  const exit = status.ExitNodeStatus;
  if (!exit || !exit.ID) {
    return ['unreachable', `no exit node in use: ${process.env.ROUTE_EXIT_NODE || 'the exit node'} was not found or not offered to this device`];
  }
  const name = routeLabel.replace(/^exit node /, '');
  if (!exit.Online) return ['unreachable', `the exit node ${name} is offline`];
  // The control server may still list an exit node as online that went away
  // moments ago; a ping through the tailnet tells.
  const ip = (exit.TailscaleIPs || []).map((prefix) => prefix.split('/')[0]).find((a) => net.isIP(a));
  if (ip) {
    try {
      const pong = await localApi('POST', `/localapi/v0/ping?ip=${encodeURIComponent(ip)}&type=disco`, 8000);
      if (pong.Err) return ['unreachable', `the exit node ${name} does not answer (${pong.Err})`];
    } catch (err) {
      return ['unreachable', `the exit node ${name} does not answer (${err.message})`];
    }
  }
  return ['reachable', 'exit node online'];
}

async function probeProxy() {
  let socket;
  try {
    socket = await connectUpstream();
    if (upstream.scheme === 'socks5') await socksHandshake(socket);
    return ['reachable', 'proxy answers'];
  } catch (err) {
    return ['unreachable', err.message];
  } finally {
    socket?.destroy();
  }
}

async function probe() {
  const [next, detail] = tailscaleSocket ? await probeTailscale() : await probeProxy();
  setState(next, detail);
  schedule(next === 'reachable' ? PROBE_EVERY_MS : PROBE_EVERY_DOWN_MS);
}

// ------------------------------------------------------------------ start

const server = http.createServer({ requireHostHeader: false, requestTimeout: 0 }, (req, res) => {
  onRequest(req, res).catch((err) => {
    log(`request failed unexpectedly (${err.message})`);
    sendPage(res, failurePage(new RouteError('internal error')));
  });
});
server.on('connect', (req, socket, head) => {
  onConnect(req, socket, head).catch(() => socket.destroy());
});
server.on('clientError', (err, socket) => socket.destroy());
server.listen(listenPort, LISTEN_HOST, () => {
  log(
    (direct ? "passing the browser's traffic on" : `passing the browser's traffic to ${routeLabel}`) +
      (allowed.length ? ` (only ${allowed.join(', ')})` : '') +
      `; private addresses: ${exceptions.count ? `${exceptions.count} from the settings` : 'none'}`,
  );
  if (direct) return;
  writeStatus();
  probe();
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
