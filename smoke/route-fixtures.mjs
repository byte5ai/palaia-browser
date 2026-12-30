// Helpers for smoke/route-test.sh, run with the image's own node in their own
// containers: `node route-fixtures.mjs <role> [arg]`.
//
//   site          the website behind the route, on a network only the proxies
//                 reach. HTTP on :8080 answers "VIA <client address>", and a
//                 WebSocket on /ws sends the same, so a page shows which
//                 address the request came from. /redirect?to=<url> sends the
//                 browser on, /link?to=<url> shows a page with a link there.
//   decoy         listens on :80, :443 and :8080 and logs every connection
//                 ("DIRECT <address>"). The DNS observer below points every
//                 name at it, so a request that left the browser directly
//                 lands here.
//   dns <ip> [forward]
//                 the browser container's DNS server (docker run --dns): logs
//                 every query ("QUERY <name>") and answers every A query with
//                 <ip>, the decoy. A lookup by the browser shows up here.
//                 With "forward", only names under palaia.test get the decoy;
//                 every other query is passed to Docker's own resolver (the
//                 Tailscale test needs real answers for the tailnet's control
//                 and relay servers). The name changing.palaia.test gets the
//                 public address 1.1.1.1 the first time and <ip> from then on.

import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';

const [role, arg, mode] = process.argv.slice(2);

function clientAddress(socket) {
  return String(socket.remoteAddress || '').replace(/^::ffff:/, '');
}

if (role === 'site') {
  const server = http.createServer((req, res) => {
    const via = clientAddress(req.socket);
    console.log(`GET ${req.headers.host}${req.url} from ${via}`);
    const { pathname, searchParams } = new URL(req.url, 'http://site');
    const to = searchParams.get('to');
    if (pathname === '/redirect') return res.writeHead(302, { location: to }).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!DOCTYPE html><title>route probe</title><p id="via">VIA ${via}</p>${pathname === '/link' ? `<a href="${to}">on</a>` : ''}\n`);
  });
  server.on('upgrade', (req, socket) => {
    const via = clientAddress(socket);
    console.log(`WS ${req.headers.host}${req.url} from ${via}`);
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const text = Buffer.from(`VIA ${via}`);
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    socket.on('error', () => {});
    socket.on('data', () => {});
  });
  server.listen(8080, () => console.log('site listening on :8080'));
} else if (role === 'decoy') {
  for (const port of [80, 443, 8080]) {
    net
      .createServer((socket) => {
        console.log(`DIRECT ${clientAddress(socket)} -> :${port}`);
        socket.on('error', () => {});
        socket.once('data', () =>
          socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n<title>DIRECT</title>DIRECT\n'));
      })
      .listen(port);
  }
  console.log('decoy listening on :80, :443, :8080');
} else if (role === 'dns') {
  const answer = (arg || '').split('.').map(Number);
  if (answer.length !== 4) throw new Error('usage: dns <IPv4 address to answer with>');
  const server = dgram.createSocket('udp4');
  let changed = false;
  server.on('message', (msg, rinfo) => {
    if (msg.length < 12) return;
    let offset = 12;
    const labels = [];
    while (offset < msg.length && msg[offset] !== 0) {
      const len = msg[offset];
      labels.push(msg.subarray(offset + 1, offset + 1 + len).toString('latin1'));
      offset += len + 1;
    }
    const qtype = msg.readUInt16BE(offset + 1);
    const question = msg.subarray(12, offset + 5);
    const name = labels.join('.');
    console.log(`QUERY ${name} type ${qtype} from ${rinfo.address}`);
    if (mode === 'forward' && !/(^|\.)palaia\.test$/i.test(name)) {
      const upstream = dgram.createSocket('udp4');
      const timer = setTimeout(() => upstream.close(), 5000);
      upstream.on('message', (reply) => {
        clearTimeout(timer);
        server.send(reply, rinfo.port, rinfo.address);
        upstream.close();
      });
      upstream.send(msg, 53, '127.0.0.11');
      return;
    }
    const header = Buffer.from(msg.subarray(0, 12));
    header.writeUInt16BE(0x8180, 2); // response, recursion desired + available, no error
    header.writeUInt16BE(1, 4); // one question
    header.writeUInt16BE(qtype === 1 ? 1 : 0, 6); // answers
    header.writeUInt16BE(0, 8);
    header.writeUInt16BE(0, 10);
    const parts = [header, question];
    if (qtype === 1) {
      const rr = Buffer.alloc(16);
      rr.writeUInt16BE(0xc00c, 0); // pointer to the name in the question
      rr.writeUInt16BE(1, 2); // A
      rr.writeUInt16BE(1, 4); // IN
      rr.writeUInt32BE(5, 6); // TTL
      rr.writeUInt16BE(4, 10);
      const first = name === 'changing.palaia.test' && !changed;
      if (first) changed = true;
      (first ? [1, 1, 1, 1] : answer).forEach((b, i) => rr.writeUInt8(b, 12 + i));
      parts.push(rr);
    }
    server.send(Buffer.concat(parts), rinfo.port, rinfo.address);
  });
  server.bind(53, () => console.log(`dns observer on :53, answering ${arg}`));
} else {
  console.error('usage: route-fixtures.mjs site | decoy | dns <ip>');
  process.exit(2);
}
