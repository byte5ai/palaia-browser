// Docker HEALTHCHECK for the managed browser add-on.
//
// Healthy only when the MCP endpoint answers a real MCP `initialize` request
// over streamable HTTP with a server result. The session it opens is closed
// again right away (HTTP DELETE), so the check leaves nothing behind.
// Chromium itself is started by the entrypoint and watched there: if it
// exits, the add-on stops and Docker restarts it. Uses Node's built-in
// fetch, no extra packages.
//
// On success it prints one JSON line, which Docker keeps in the container's
// health log (`docker inspect`, State.Health.Log[].Output):
//   {"mcp":"ok","route":{"route":"direct"}}
//   {"mcp":"ok","route":{"route":"proxy","target":"proxy socks5://…:1080",
//    "state":"reachable"|"unreachable"|"starting","detail":"…","checked_at":…,
//    "last_ok_at":…,"last_error_at":…}}
// The route's state comes from route-proxy.cjs and never holds credentials. A
// route that is down does not make the add-on unhealthy: the browser and its
// screen keep working, and pages say the route is unreachable.
//
// "sign_in" lists the websites that asked for a sign-in, written by
// sign-in.cjs: [{"site":"example.com","since":"…"}], empty when there is none.

import { readFileSync } from 'node:fs';

const URL_MCP = 'http://127.0.0.1:8931/mcp';
const ROUTE_STATUS_FILE = '/tmp/runtime/route-status.json';
const SIGN_IN_FILE = '/tmp/runtime/sign-in.json';
const TIMEOUT_MS = 4000;

async function main() {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(URL_MCP, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'palaia-healthcheck', version: '1' },
      },
    }),
  });
  const body = await res.text();
  const sessionId = res.headers.get('mcp-session-id');
  if (sessionId) {
    await fetch(URL_MCP, {
      method: 'DELETE',
      signal,
      headers: { 'mcp-session-id': sessionId },
    }).catch(() => {});
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!body.includes('"serverInfo"')) throw new Error('no initialize result in response');
}

function routeStatus() {
  if ((process.env.ROUTE || 'direct') === 'direct') return { route: 'direct' };
  try {
    return JSON.parse(readFileSync(ROUTE_STATUS_FILE, 'utf8'));
  } catch {
    return { route: process.env.ROUTE, state: 'starting', detail: 'no state reported yet' };
  }
}

function signIns() {
  try {
    return JSON.parse(readFileSync(SIGN_IN_FILE, 'utf8'));
  } catch {
    return [];
  }
}

main().then(
  () => {
    console.log(JSON.stringify({ mcp: 'ok', route: routeStatus(), sign_in: signIns() }));
    process.exit(0);
  },
  (err) => {
    console.error(`unhealthy: ${err.message}`);
    process.exit(1);
  },
);
