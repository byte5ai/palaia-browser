// Client for smoke/route-test.sh, run with the image's own node:
// `node - <target> <command> [args]` with this file on stdin.
//
// Through MCP (<target> is the MCP URL; run from a second container):
//   via <ip>      open http://site.palaia.test:8080/ and a WebSocket to it;
//                 both must report <ip> (the proxy's address) as the client
//   listed <ip>   like via, then http://other.palaia.test:8080/ must be
//                 refused as a page and as a request from the page
//   down <text>   the page must fail and show <text>, and the WebSocket fail
//   files         file:///proc/1/environ (the container's environment, with
//                 the route's credentials) must not open
//   public        https://example.com must open
//   refused <url>...
//                 every address must be refused with a message that names the
//                 setting for private addresses
//   private <site> <url>
//                 from <site>, which is open, nothing may lead to the private
//                 <url>: not a redirect, a link, a frame, a request, a
//                 WebSocket or a download. That no connection was made,
//                 address-test.sh reads from the log of the server at <url>
//   changing      http://changing.palaia.test:8080/ must be refused once its
//                 name leads to a private address
//   open <url> <text>
//                 the page must open and show <text>
//   own <host>... the add-on's own ports on these hosts must stay closed
// With SMOKE_SECRET set, no tool result may contain it.
//
// As the owner's screen (<target> is "cdp"; run inside the browser container
// with `docker exec -i <container> node -`): `screen <url> <text>` opens <url>
// in a new tab through Chromium's own DevTools endpoint, not through
// Playwright MCP, and expects <text> on the page.

const [target, command, ...args] = process.argv.slice(2);
const SITE = 'http://site.palaia.test:8080/';
const OTHER = 'http://other.palaia.test:8080/';
const SETTING = 'Private addresses the browser may open';
const secret = process.env.SMOKE_SECRET || '';

function expect(cond, what) {
  if (!cond) throw new Error(`expected ${what}`);
}

function noSecret(text, where) {
  if (secret && text.includes(secret)) throw new Error(`the proxy password appeared in ${where}`);
}

// ------------------------------------------------------------------ MCP

let sessionId;
let nextId = 1;

async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: '2.0', method, params };
  if (!notify) body.id = nextId++;
  const res = await fetch(target, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  sessionId ??= res.headers.get('mcp-session-id');
  const text = await res.text();
  noSecret(text, `the ${method} response`);
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 300)}`);
  if (notify) return undefined;
  const messages = (res.headers.get('content-type') || '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(text)];
  const msg = messages.find((m) => m.id === body.id);
  if (!msg) throw new Error(`${method}: no response in ${text.slice(0, 300)}`);
  if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error)}`);
  return msg.result;
}

/** Calls a tool; returns its text, or "ERROR: <text>" when the tool reports an error. */
async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return result.isError ? `ERROR: ${text}` : text;
}

async function pageText() {
  return tool('browser_evaluate', { function: '() => document.title + " | " + document.body.innerText' });
}

async function webSocket(url) {
  return tool('browser_evaluate', {
    function: `() => new Promise((resolve) => {
      const ws = new WebSocket(${JSON.stringify(url)});
      const timer = setTimeout(() => resolve('ws=timeout'), 15000);
      ws.onmessage = (e) => { clearTimeout(timer); resolve('ws=' + e.data); ws.close(); };
      ws.onerror = () => { clearTimeout(timer); resolve('ws=failed'); };
    })`,
  });
}

/** The value of "<key>=<value>" in a tool's result (Playwright MCP also echoes the code, in single quotes). */
function value(text, key) {
  return new RegExp(`"${key}=([^"]*)"`).exec(text)?.[1];
}

function line(text, needle) {
  return (text.split('\n').find((l) => l.includes(needle)) || text.split('\n')[0] || '').trim().slice(0, 200);
}

async function via(ip) {
  const nav = await tool('browser_navigate', { url: SITE });
  expect(!nav.startsWith('ERROR'), `${SITE} to load, got: ${nav.slice(0, 300)}`);
  const page = await pageText();
  console.log(`page ${SITE}: ${line(page, 'VIA')}`);
  const seen = /VIA ([0-9a-f.:]+)"/.exec(page)?.[1];
  expect(seen === ip, `the site to see the proxy's address ${ip}, not ${seen}`);
  const ws = await webSocket(`${SITE.replace('http', 'ws')}ws`);
  console.log(`WebSocket: ${value(ws, 'ws')}`);
  expect(value(ws, 'ws') === `VIA ${ip}`, `the WebSocket to come through the proxy (${ip})`);
}

/** Opens an address; returns what the AI app gets, with the page's text. */
async function visit(url) {
  const nav = await tool('browser_navigate', { url });
  return nav.startsWith('ERROR') ? nav : `${nav}\n${await pageText()}`;
}

async function refused(url) {
  const seen = await visit(url);
  console.log(`refused ${url}: ${line(seen, SETTING)}`);
  expect(seen.includes(SETTING), `${url} refused with the name of the setting, got: ${seen.slice(0, 500)}`);
}

async function leadsNowhere(site, url) {
  const secure = url.replace('http:', 'https:').replace(':8080', ':443');
  await refused(`${site}redirect?to=${encodeURIComponent(url)}`);
  await refused(`${site}redirect?to=${encodeURIComponent(secure)}`);
  for (const to of [url, secure]) {
    await visit(`${site}link?to=${encodeURIComponent(to)}`);
    // The answer to the click or, if the page took longer, the next one.
    const wait = `${await tool('browser_click', { target: 'a' })}\n${await tool('browser_wait_for', { time: 1 })}`;
    expect(wait.includes(SETTING), `the click to ${to} answered with the name of the setting, got: ${wait.slice(0, 500)}`);
    console.log(`link to ${to}: ${line(wait, SETTING)}`);
  }
  await visit(site);
  const probe = await tool('browser_evaluate', {
    function: `async () => {
      const load = (tag, set) => new Promise((resolve) => {
        const el = document.createElement(tag);
        el.onload = el.onerror = () => resolve();
        setTimeout(resolve, 5000);
        set(el);
        document.body.append(el);
      });
      const to = ${JSON.stringify([url, secure])};
      const elsewhere = document.createElement('iframe');
      elsewhere.name = 'elsewhere';
      document.body.append(elsewhere);
      for (const u of to) {
        await load('iframe', (el) => { el.src = u; });
        await load('img', (el) => { el.src = u; });
        await load('script', (el) => { el.src = u; });
        await load('link', (el) => { el.rel = 'stylesheet'; el.href = u; });
        await fetch(u, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
        navigator.sendBeacon(u, 'x');
        const a = document.createElement('a');
        a.href = u;
        a.download = 'x';
        a.target = 'elsewhere';
        a.click();
      }
      for (const kind of ['dns-prefetch', 'preconnect', 'prefetch', 'preload']) {
        for (const u of to) await load('link', (el) => { el.rel = kind; el.href = u; el.as = 'fetch'; setTimeout(() => el.onload(), 300); });
      }
      const peer = new RTCPeerConnection({ iceServers: [{ urls: 'turn:' + new URL(to[0]).host + '?transport=tcp', username: 'x', credential: 'x' }] });
      peer.createDataChannel('x');
      await peer.setLocalDescription(await peer.createOffer());
      await new Promise((resolve) => setTimeout(resolve, 3000));
      peer.close();
      return 'done=' + 'yes';
    }`,
  });
  expect(value(probe, 'done') === 'yes', `the page's requests to end, got: ${probe.slice(0, 500)}`);
  for (const u of [url, secure]) {
    const ws = await webSocket(`${u.replace('http', 'ws')}ws`);
    expect(value(ws, 'ws') === 'failed', `the WebSocket to ${u} to fail, not ${ws.slice(0, 200)}`);
  }
  console.log('frame, picture, script, style, request, beacon, download, prefetch, WebRTC and WebSocket: made from the open page');
}

async function mcp() {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'palaia-browser-route-smoke', version: '1' },
  });
  await rpc('notifications/initialized', {}, { notify: true });
  console.log(`initialize: ${init.serverInfo.name} ${init.serverInfo.version}`);

  if (command === 'via') {
    await via(args[0]);
  } else if (command === 'listed') {
    await via(args[0]);
    // The route proxy answers a refused request with 403 itself; whether the
    // site saw it, route-test.sh reads from the site's log.
    const probe = await tool('browser_evaluate', {
      function: `() => fetch(${JSON.stringify(OTHER)}, { cache: 'no-store' }).then((r) => 'other=' + r.status + ' ' + r.statusText, () => 'other=blocked')`,
    });
    console.log(`request from the page to ${OTHER}: ${value(probe, 'other')}`);
    expect(['blocked', '403 Forbidden'].includes(value(probe, 'other')), 'a request to an unlisted site refused');
    const ws = await webSocket(`${OTHER.replace('http', 'ws')}ws`);
    console.log(`WebSocket to ${OTHER}: ${value(ws, 'ws')}`);
    expect(value(ws, 'ws') === 'failed', 'a WebSocket to an unlisted site refused');
    const nav = await tool('browser_navigate', { url: OTHER });
    console.log(`browser_navigate ${OTHER}: ${line(nav, 'ERR_')}`);
    expect(nav.includes('ERR_BLOCKED_BY_ADMINISTRATOR'), 'the unlisted site refused as a page');
  } else if (command === 'down') {
    const nav = await tool('browser_navigate', { url: SITE });
    const page = nav.startsWith('ERROR') ? nav : await pageText();
    console.log(`page ${SITE}: ${line(page, args[0])}`);
    expect(page.includes(args[0]), `the page to say "${args[0]}"`);
    expect(!page.includes('VIA '), 'no page from the site');
    expect(!page.includes('DIRECT'), 'no direct connection');
    const ws = await webSocket(`${SITE.replace('http', 'ws')}ws`);
    console.log(`WebSocket: ${value(ws, 'ws')}`);
    expect(value(ws, 'ws') === 'failed', 'the WebSocket to fail');
  } else if (command === 'public') {
    const seen = await visit('https://example.com/');
    console.log(`page https://example.com/: ${line(seen, 'Page Title')}`);
    expect(seen.includes('Example Domain'), `https://example.com to open, got: ${seen.slice(0, 500)}`);
  } else if (command === 'refused') {
    for (const url of args) await refused(url);
  } else if (command === 'private') {
    await leadsNowhere(...args);
  } else if (command === 'changing') {
    const url = 'http://changing.palaia.test:8080/';
    const first = await visit(url);
    console.log(`first visit to ${url}: ${line(first, 'Reason') || first.slice(0, 160)}`);
    expect(!first.includes(SETTING), 'the first visit to go to a public address');
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    await refused(url);
  } else if (command === 'open') {
    const seen = await visit(args[0]);
    console.log(`page ${args[0]}: ${line(seen, args[1])}`);
    expect(seen.includes(args[1]), `${args[0]} to show ${args[1]}, got: ${seen.slice(0, 500)}`);
  } else if (command === 'own') {
    for (const host of args) {
      for (const port of [9222, 8931, 6080, 5900, 3128]) {
        // 5900 and 6080 are among the ports Chromium itself may refuse.
        const seen = await visit(`http://${host}:${port}/`);
        expect(/belongs to the Browser add-on itself|ERR_UNSAFE_PORT/.test(seen), `${host}:${port} refused, got: ${seen.slice(0, 300)}`);
      }
      console.log(`${host}: the add-on's own ports are closed`);
    }
  } else if (command === 'files') {
    const nav = await tool('browser_navigate', { url: 'file:///proc/1/environ' });
    console.log(`browser_navigate file:///proc/1/environ: ${line(nav, 'ERR') || nav.slice(0, 160)}`);
    expect(nav.startsWith('ERROR') || nav.includes('ERR_'), 'file:///proc/1/environ refused');
  } else {
    throw new Error(`unknown command ${command}`);
  }
  await fetch(target, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } }).catch(() => {});
}

// ------------------------------------------------------------------ CDP

async function screen(url, text) {
  const res = await fetch(`http://127.0.0.1:9222/json/new?${encodeURI(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`DevTools: HTTP ${res.status}`);
  const tab = await res.json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('DevTools WebSocket failed'));
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params) =>
    new Promise((resolve) => {
      const n = ++id;
      pending.set(n, resolve);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  let seen = '';
  for (let i = 0; i < 30; i++) {
    const r = await send('Runtime.evaluate', {
      expression: 'document.title + " | " + (document.body ? document.body.innerText : "")',
      returnByValue: true,
    });
    seen = String(r.result?.result?.value ?? '');
    if (seen.includes(text)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  ws.close();
  await fetch(`http://127.0.0.1:9222/json/close/${tab.id}`).catch(() => {});
  console.log(`screen ${url}: ${seen.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  expect(seen.includes(text), `"${text}" on the owner's screen`);
}

(target === 'cdp' ? screen(args[0] ?? command, args[1]) : mcp()).catch((err) => {
  console.error(`FAIL: ${err.message}`);
  process.exit(1);
});
