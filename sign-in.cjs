// Notices when a website wants a sign-in (byte5ai/palaia-browser#2).
//
// An AI app whose site has signed the owner out lands on the site's sign-in
// page again and again. The answer then says so, and the add-on's health
// check reports the site, so palaia can tell the owner.
//
// The page's text is never judged. A page counts as a sign-in page when
//   - the site answered with HTTP 401, or
//   - it shows a field for a user name or password (by the field's type and
//     autocomplete purpose, visible, and not a form for a new password), and
//     either its address is that of a sign-in page or the AI app asked for
//     another page of the site and was sent here. A front page often leads on
//     to a start page with a login box, so from there the page must consist of
//     little else than the form.
// A login box in the header of a page the AI app asked for is no sign-in page.
'use strict';

const fs = require('node:fs');

const STATE_FILE = process.env.PALAIA_BROWSER_SIGN_IN_FILE || '/tmp/runtime/sign-in.json';
const TABS_URL = 'http://127.0.0.1:9222/json/list';
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_SITES = 10;
const WATCH_MS = 3000;

const SIGN_IN_WORD = /(^|[/._-])(log-?[io]n|sign-?in|sso|oauth2?|saml2?|openid|authenticate|authorize|anmelden|anmeldung|einloggen|connexion|accedi|iniciar-sesion|sessions?\/new)([/._-]|$)/i;

function parse(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
const bare = (host) => host.replace(/^www\./, '');
const sameSite = (a, b) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
const pathOf = (url) => url.pathname.replace(/\/+$/, '');
const looksLikeSignIn = (url) =>
  /^(log-?in|sign-?in|sso|auth|idp?)\./i.test(url.hostname) || SIGN_IN_WORD.test(pathOf(url));

// site -> { site, since, at, page, tab }: `page` is the page that was asked
// for (never written out), `at` the sign-in page, `tab` the tab showing it.
const waiting = new Map();
let watcher;

function save() {
  const now = Date.now();
  for (const [site, entry] of waiting) if (now - entry.since > KEEP_MS) waiting.delete(site);
  const list = [...waiting.values()].slice(-MAX_SITES).map(({ site, since }) => ({ site, since: new Date(since).toISOString() }));
  try {
    fs.writeFileSync(`${STATE_FILE}.new`, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(`${STATE_FILE}.new`, STATE_FILE);
  } catch (error) {
    console.error(`[palaia-browser] sign-in state not written: ${error.message}`);
  }
  if (waiting.size && !watcher) {
    watcher = setInterval(() => void watch(), WATCH_MS);
    watcher.unref();
  } else if (!waiting.size && watcher) {
    clearInterval(watcher);
    watcher = undefined;
  }
}

function done(site) {
  if (!waiting.delete(site)) return;
  console.error(`[palaia-browser] sign-in: ${site} no longer waits for one`);
  save();
}

/** The owner signs in on the screen without any tool call, so the tabs are watched. */
async function watch() {
  let tabs;
  try {
    tabs = await (await fetch(TABS_URL, { signal: AbortSignal.timeout(2000) })).json();
  } catch {
    return;
  }
  for (const entry of [...waiting.values()]) {
    entry.tab ??= tabs.find((tab) => tab.type === 'page' && tab.url === entry.at)?.id;
    const url = parse(tabs.find((tab) => tab.id === entry.tab)?.url);
    if (url && url.href !== entry.at && sameSite(bare(url.hostname), entry.site) && !looksLikeSignIn(url)) done(entry.site);
  }
  save();
}

// Runs in the page.
function inspect() {
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 1 && box.height > 1 && getComputedStyle(el).visibility !== 'hidden' && !el.disabled;
  };
  const purpose = (el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
  const fields = [...document.querySelectorAll('input')].filter(shown);
  const passwords = fields.filter((el) => el.type === 'password');
  const isField = (el) => el.type === 'password' || purpose(el).some((p) => ['username', 'current-password', 'webauthn'].includes(p));
  const credentials = fields.filter(isField);
  // How much text the page has besides the form with the credentials.
  const form = credentials[0]?.closest('form');
  const besides = document.body.innerText.length - (form?.innerText.length || 0);
  return {
    status: performance.getEntriesByType('navigation')[0]?.responseStatus || 0,
    fresh: passwords.length > 1 || fields.some((el) => purpose(el).includes('new-password')),
    field: credentials.length > 0,
    only: credentials.some((el) => !el.closest('header, nav, aside, footer')) && besides < 300,
  };
}

/**
 * Looks at the page after a tool call. `asked` is the address the AI app
 * navigated to, if it did. Returns lines for the answer.
 */
async function check(tab, asked) {
  if (!tab || tab.modalStates().length) return [];
  const url = parse(tab.page.url());
  if (!url) return [];
  const requested = asked && parse(/^[a-z][a-z0-9+.-]*:/i.test(asked) ? asked : `https://${asked}`);
  const seen = await Promise.race([
    tab.page.evaluate(inspect).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 2000).unref()),
  ]);
  if (!seen) return [];
  const sentHere = requested && (pathOf(requested) !== '' || seen.only) &&
    (pathOf(requested) !== pathOf(url) || !sameSite(bare(requested.hostname), bare(url.hostname)));
  // Looked at again without having moved on, it still is what it was.
  const still = !requested && [...waiting.values()].some((entry) => entry.tabRef?.deref() === tab && entry.at === url.href);
  const needed = seen.status === 401 || (seen.field && !seen.fresh && (looksLikeSignIn(url) || sentHere || still));

  if (!needed) {
    for (const entry of [...waiting.values()]) {
      if (!sameSite(bare(url.hostname), entry.site)) continue;
      // Asking for another, public page of the site proves nothing.
      if (url.href.split('#')[0] === entry.page || (!requested && entry.tabRef?.deref() === tab)) done(entry.site);
    }
    return [];
  }

  // A site may sign in elsewhere (login.example.net); name the one asked for.
  const known = [...waiting.values()].find((entry) => entry.tabRef?.deref() === tab && !requested);
  const site = known?.site || bare((requested || url).hostname);
  const previous = waiting.get(site);
  if (!previous) console.error(`[palaia-browser] sign-in: ${site} asks for one`);
  waiting.set(site, {
    site,
    since: previous?.since ?? Date.now(),
    at: url.href,
    page: requested ? requested.href.split('#')[0] : previous?.page,
    tab: undefined,
    tabRef: new WeakRef(tab),
  });
  save();
  void watch();
  return [
    `- ${site} asks for a sign-in: the browser is not signed in there, or the sign-in has expired.`,
    "- Tell the owner to sign in on the browser's screen in the palaia dashboard (Add-ons, Browser), then open the page again. Trying again before that leads back here.",
  ];
}

/** The AI app opens another page, so its tab no longer tells about the sign-in. */
function navigating(tab) {
  for (const entry of waiting.values()) {
    if (tab && entry.tabRef?.deref() === tab) Object.assign(entry, { tab: 'left', tabRef: undefined });
  }
}

save();
module.exports = { check, navigating };
