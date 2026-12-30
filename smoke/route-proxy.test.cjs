// How route-proxy.cjs passes traffic on, against small servers on this machine,
// without a browser. Run with `node --test smoke/route-proxy.test.cjs`.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

/** Starts the proxy; it and `servers` end with the test. */
async function proxy(t, env = {}, servers = []) {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((done) => probe.close(done));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'route-proxy.cjs')], {
    env: { PATH: process.env.PATH, ROUTE_KIND: 'direct', ROUTE_LISTEN_PORT: String(port), PRIVATE_ADDRESSES: '127.0.0.1', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => {
    child.kill();
    for (const server of servers) server.close();
  });
  await once(child.stderr, 'data');
  child.stderr.resume();
  return { child, port };
}

function get(port, url) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, agent: false }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function connect(port, target) {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const [head] = await once(socket, 'data');
  return { socket, head: head.toString('latin1') };
}

test('an answer that cannot be passed on does not end the proxy', async (t) => {
  let answer;
  const site = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => socket.end(answer));
  });
  const at = await listen(site);
  const { child, port } = await proxy(t, {}, [site]);
  for (answer of ['HTTP/1.1 099 x\r\n\r\n', 'HTTP/1.1 200 a\x01b\r\nContent-Length: 0\r\n\r\n',
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n', 'nonsense\r\n\r\n']) {
    const { status } = await get(port, `http://127.0.0.1:${at}/`);
    assert.ok([200, 502].includes(status), `${JSON.stringify(answer)}: ${status}`);
  }
  answer = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfine';
  assert.deepEqual(await get(port, `http://127.0.0.1:${at}/`), { status: 200, body: 'fine' });
  assert.equal(child.exitCode, null);
});

test('a request the browser gives up ends at the site, too', async (t) => {
  const gone = [];
  const site = http.createServer((req, res) => {
    gone.push(once(res, 'close'));
    if (req.url === '/stream') res.write('data: 1\n\n');
  });
  const at = await listen(site);
  const { port } = await proxy(t, {}, [site]);
  for (const url of ['/stream', '/silent']) {
    const req = http.get({ host: '127.0.0.1', port, path: `http://127.0.0.1:${at}${url}`, agent: false });
    req.on('error', () => {});
    await once(site, 'request');
    await sleep(100);
    req.destroy();
    const ended = await Promise.race([gone.at(-1).then(() => true), sleep(3000, false)]);
    assert.ok(ended, `${url} is still open at the site`);
  }
});

test('a slow reader gets a tunnelled transfer to its last byte', async (t) => {
  // The last bytes were lost only when they still waited in the proxy as the
  // site closed. Which size leaves some there depends on the system's buffers,
  // so many are tried, less apart than the proxy holds (64 KiB).
  const most = 8_000_000;
  const content = Buffer.alloc(most, 1);
  const site = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (size) => socket.end(content.subarray(0, Number(size))));
  });
  const at = await listen(site);
  const { port } = await proxy(t, {}, [site]);
  const sizes = Array.from({ length: most / 50_000 }, (_, i) => (i + 1) * 50_000);
  const transfer = async (size) => {
    const { socket } = await connect(port, `127.0.0.1:${at}`);
    socket.pause();
    socket.write(String(size));
    await sleep(200);
    let got = 0;
    socket.on('data', (chunk) => (got += chunk.length));
    socket.resume();
    await once(socket, 'close');
    return got;
  };
  while (sizes.length) {
    const some = sizes.splice(0, 16);
    assert.deepEqual(await Promise.all(some.map(transfer)), some);
  }
});

test('closed addresses and own ports are refused, on a route by name as well', async (t) => {
  const closed = await proxy(t, { PRIVATE_ADDRESSES: '' });
  assert.equal((await get(closed.port, 'http://127.0.0.1:1/')).status, 403);
  assert.match((await connect(closed.port, '10.0.0.1:443')).head, /^HTTP\/1\.1 403/);

  const asked = [];
  const route = http.createServer().on('connect', (req, socket) => {
    asked.push(req.url);
    socket.end('HTTP/1.1 200 OK\r\n\r\n');
  });
  const at = await listen(route);
  const { port } = await proxy(t, {
    ROUTE_KIND: 'proxy', ROUTE_UPSTREAM: `http://127.0.0.1:${at}`, ROUTE_OWN_PORTS: '9222', PRIVATE_ADDRESSES: 'nas.example.com',
  }, [route]);
  assert.match((await connect(port, 'nas.example.com:9222')).head, /^HTTP\/1\.1 403/);
  assert.match((await connect(port, 'nas.example.com:443')).head, /^HTTP\/1\.1 200/);
  assert.match((await connect(port, '192.168.1.1:443')).head, /^HTTP\/1\.1 403/);
  assert.deepEqual(asked, ['nas.example.com:443']);
});
