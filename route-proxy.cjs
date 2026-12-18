// The browser's only way out when the owner chose a route (byte5ai/palaia-browser#9).
//
// Chromium is told (by managed policy) to send every request to this proxy on
// 127.0.0.1 and is unable to look up any name itself (--host-resolver-rules).
// This process hands each request on to the owner's route, never anywhere
// else:
//
//   ROUTE_UPSTREAM=socks5://host:port   a SOCKS5 proxy; names are resolved by
//                                       the proxy (the request carries the
//                                       name, never an address looked up here)
//   ROUTE_UPSTREAM=http://host:port     an HTTP proxy: CONNECT for https and
//                                       WebSockets, absolute-form for plain http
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
// health check reports.
'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const LISTEN_HOST = '127.0.0.1';
const CONNECT_TIMEOUT_MS = 15000;
const PROBE_EVERY_MS = 30000;
const PROBE_EVERY_DOWN_MS = 5000;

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
const routeKind = process.env.ROUTE_KIND || 'proxy';
const statusFile = process.env.ROUTE_STATUS_FILE || '';
const tailscaleSocket = process.env.ROUTE_TAILSCALE_SOCKET || '';
const routeLabel = process.env.ROUTE_LABEL || '';
const username = process.env.ROUTE_USERNAME || '';
const password = process.env.ROUTE_PASSWORD || '';
// Nothing below needs the secret in the environment any more.
delete process.env.ROUTE_PASSWORD;

const upstream = parseUpstream(process.env.ROUTE_UPSTREAM || '');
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

// ---------------------------------------------------------- connecting out

function connectUpstream() {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: upstream.host, port: upstream.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new RouteError(`no answer from ${routeLabel} within ${CONNECT_TIMEOUT_MS / 1000} s`));
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new RouteError(`cannot connect to ${routeLabel} (${err.code || err.message})`));
    });
  });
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

function track(err) {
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

function routeDown(err) {
  if (err instanceof TargetError) return plainPage(502, 'Site not reachable through the route', err.message);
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
  res.writeHead(page.status, {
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
    sendPage(res, routeDown(err));
    return;
  }
  const headers = endToEnd(req.headers);
  const options = { method: req.method, headers };
  if (upstream.scheme === 'http') {
    // Plain http goes to an HTTP proxy in absolute form (many proxies refuse
    // CONNECT to ports other than 443).
    Object.assign(options, { host: upstream.host, port: upstream.port, path: target.href, agent: httpAgent });
    if (proxyAuthorization) headers['proxy-authorization'] = proxyAuthorization;
  } else {
    let socket;
    try {
      socket = await tunnel(host, port);
    } catch (err) {
      track(err);
      sendPage(res, routeDown(err));
      return;
    }
    Object.assign(options, {
      host,
      port,
      path: target.pathname + target.search,
      createConnection: () => socket,
    });
    headers.host = target.host;
  }
  const out = http.request(options, (upstreamRes) => {
    if (upstream.scheme === 'http' && upstreamRes.statusCode === 407) {
      upstreamRes.resume();
      const err = new RouteError(
        username ? `${routeLabel} refused the user name or password` : `${routeLabel} wants a user name and password`,
      );
      track(err);
      sendPage(res, routeDown(err));
      return;
    }
    markWorking();
    res.writeHead(upstreamRes.statusCode, upstreamRes.statusMessage, endToEnd(upstreamRes.headers));
    upstreamRes.pipe(res);
    upstreamRes.on('error', () => res.destroy());
  });
  // The tunnel was paused after its handshake; the HTTP client reads from it
  // once it is attached.
  out.on('socket', (socket) => socket.resume());
  out.setTimeout(CONNECT_TIMEOUT_MS * 8, () => out.destroy(new Error('timeout')));
  out.on('error', (err) => {
    const routeErr =
      upstream.scheme === 'http' && !res.headersSent
        ? new RouteError(`cannot connect to ${routeLabel} (${err.code || err.message})`)
        : new TargetError(`the connection broke off (${err.code || err.message})`);
    if (!res.headersSent) {
      track(routeErr);
      sendPage(res, routeDown(routeErr));
    } else {
      res.destroy();
    }
  });
  req.pipe(out);
}

function markWorking() {
  if (state.state !== 'reachable' && !tailscaleSocket) setState('reachable', 'working');
}

async function onConnect(req, clientSocket, head) {
  clientSocket.on('error', () => {});
  let host;
  let port;
  try {
    const url = new URL(`http://${req.url}`);
    host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    port = Number(url.port);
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
    socket = await tunnel(host, port);
  } catch (err) {
    track(err);
    // Chromium shows its own error page for a failed tunnel
    // (ERR_TUNNEL_CONNECTION_FAILED); the reason is in the add-on's log and
    // status.
    clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  markWorking();
  socket.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => socket.destroy());
  socket.on('close', () => clientSocket.destroy());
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

const server = http.createServer({ requireHostHeader: false }, (req, res) => {
  onRequest(req, res).catch((err) => {
    log(`request failed unexpectedly (${err.message})`);
    sendPage(res, routeDown(new RouteError('internal error')));
  });
});
server.on('connect', (req, socket, head) => {
  onConnect(req, socket, head).catch(() => socket.destroy());
});
server.on('clientError', (err, socket) => socket.destroy());
server.listen(listenPort, LISTEN_HOST, () => {
  log(`passing the browser's traffic to ${routeLabel}` + (allowed.length ? ` (only ${allowed.join(', ')})` : ''));
  writeStatus();
  probe();
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
