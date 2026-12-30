// Keeps sign-ins across a stop, whatever Chromium manages to write
// (byte5ai/palaia-browser#21).
//
// Chromium holds changed cookies in memory for up to 30 seconds before it
// writes them to the profile. A regular exit writes the rest, but once a
// cookie set right before a restart was gone after it. So the entrypoint runs
//
//   node cookies.cjs save      right before it stops Chromium: writes the
//                              cookies as they are now to a file
//   node cookies.cjs restore   right after Chromium started, before anything
//                              uses it: puts back what the profile lacks
//
// The file is used once and deleted. It is as sensitive as the profile next to
// it. Cookies that end with the browser session are left out, as Chromium
// itself forgets them at a restart. The log gets numbers, never a cookie.
'use strict';

const fs = require('node:fs');

const FILE = process.env.PALAIA_BROWSER_COOKIES_FILE || '/data/cookies-at-stop.json';
const PORT = process.env.PALAIA_BROWSER_CDP_PORT || 9222;
const TIMEOUT_MS = 3000;
const log = (text) => console.error(`[palaia-browser] cookies: ${text}`);

async function connect() {
  const version = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const socket = new WebSocket((await version.json()).webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('no connection to Chromium'));
  });
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const { resolve, reject } = pending.get(message.id) || {};
    pending.delete(message.id);
    if (message.error) reject?.(new Error(message.error.message));
    else resolve?.(message.result);
  };
  return (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const lasting = async (send) => (await send('Storage.getCookies')).cookies.filter((cookie) => !cookie.session);
const key = (cookie) => JSON.stringify([
  cookie.name, cookie.domain, cookie.path, cookie.partitionKey ?? null, cookie.sourceScheme, cookie.sourcePort,
]);

function toParam(cookie) {
  const { name, value, domain, path, expires, httpOnly, secure, sameSite, priority, sourceScheme, sourcePort, partitionKey } = cookie;
  // Without a leading dot the cookie belongs to that host alone. Chromium only
  // makes such a cookie from an address, not from a domain.
  const where = domain.startsWith('.') ? { domain } : { url: `${secure ? 'https' : 'http'}://${domain}/` };
  return { name, value, path, expires, httpOnly, secure, sameSite, priority, sourceScheme, sourcePort, partitionKey, ...where };
}

async function save() {
  const cookies = await lasting(await connect());
  const temporary = `${FILE}.new`;
  fs.rmSync(temporary, { force: true });
  const out = fs.openSync(temporary, 'wx', 0o600);
  fs.writeSync(out, JSON.stringify(cookies));
  fs.fsyncSync(out);
  fs.closeSync(out);
  fs.renameSync(temporary, FILE);
}

async function restore() {
  if (!fs.existsSync(FILE)) return;
  const text = fs.readFileSync(FILE, 'utf8');
  // Gone before it is used: a later start must never bring back old sign-ins.
  fs.rmSync(FILE);
  const saved = JSON.parse(text);
  const send = await connect();
  const present = new Map((await lasting(send)).map((cookie) => [key(cookie), cookie]));
  const now = Date.now() / 1000;
  // A sign-in can be extended without a new value, so the end counts as well.
  const same = (cookie, other) => other?.value === cookie.value && Math.abs(other.expires - cookie.expires) < 1;
  const missing = saved.filter((cookie) => cookie.expires > now && !same(cookie, present.get(key(cookie))));
  let failed = 0;
  for (const cookie of missing) {
    // One by one: a single refused cookie would otherwise refuse them all.
    await send('Storage.setCookies', { cookies: [toParam(cookie)] }).catch(() => failed++);
  }
  if (missing.length) log(`Chromium had not saved ${missing.length} of ${saved.length} at the last stop; put back ${missing.length - failed}`);
}

const action = { save, restore }[process.argv[2]];
if (!action) {
  console.error('usage: cookies.cjs save | restore');
  process.exit(2);
}
setTimeout(() => {
  log(`${process.argv[2]} took too long`);
  process.exit(1);
}, TIMEOUT_MS);
action().then(() => process.exit(0), (error) => {
  log(`${process.argv[2]} failed: ${error.message}`);
  process.exit(1);
});
