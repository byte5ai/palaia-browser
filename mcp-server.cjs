// Starts Playwright MCP as its own cli.js does, with these changes: two tools are
// withheld, answers hold the page's content instead of links to files, files
// can be taken out of and into the browser, and a website that asks for a
// sign-in is named.
//
// 1. The withheld tools.
//
// `browser_run_code_unsafe` runs arbitrary JavaScript in this Node process
// (its own description: "RCE-equivalent"). Playwright MCP counts it as a core
// tool, which no command-line flag or config file switches off. An AI app
// that a web page talked into calling it could read or rewrite anything this
// process can reach, including the site-access policy the entrypoint writes,
// and could connect anywhere without going through the browser at all. So the
// add-on never offers it: the tool is taken out of the list Playwright MCP
// builds its tool set from, before the server starts.
//
// This uses the same internal module @playwright/mcp's cli.js and index.js
// load (`playwright-core/lib/coreBundle`). If an update renames or moves the
// tool, the server refuses to start instead of offering it, and the smoke
// test fails.
//
// 2. Answers without links to files (byte5ai/palaia-browser#15).
//
// After an action such as browser_navigate or browser_click, Playwright MCP
// writes the page snapshot to a file in its output directory and answers with
// a link to it, and it points to new console messages the same way. That suits
// an AI app on the same machine. Here the files are inside the container and
// no tool reads them, so the snapshot goes into the answer itself, as
// browser_snapshot does it, and the console hint names the tool that returns
// the messages. No flag or config option does this. The smoke test fails if an
// update brings the links back.
//
// 3. Files (files.cjs) and sign-ins (sign-in.cjs). Their tools join the list,
// and their notes go into the answer as sections of their own.
//
// 4. Why a page did not open (byte5ai/palaia-browser#24). For https Chromium
// only says that the tunnel failed; route-proxy.cjs knows the reason, such as a
// private address the owner has not opened, and it joins the answer.
//
// 5. Credentials in network requests. The owner signs in on the screen, and
// Playwright MCP keeps the requests of every tab. browser_network_request would
// hand an AI app what they sent and got: the password, cookies, tokens. No
// filter knows every form these take, so the tool is withheld as well. The list
// of requests stays, with addresses that end before their parameters.
'use strict';

const WITHHELD = ['browser_run_code_unsafe', 'browser_network_request'];

const { program } = require('playwright-core/lib/utilsBundle');
const { tools } = require('playwright-core/lib/coreBundle');
const packageJSON = require('@playwright/mcp/package.json');
const files = require('./files.cjs');
const signIn = require('./sign-in.cjs');
const fs = require('node:fs');

const list = tools.browserTools;
for (const name of WITHHELD) {
  const index = Array.isArray(list) ? list.findIndex((tool) => tool.schema?.name === name) : -1;
  if (index < 0) {
    console.error(
      `[palaia-browser] Playwright MCP ${packageJSON.version} has no ${name} tool where this ` +
        'launcher expects it; refusing to start rather than offer it. Check mcp-server.cjs ' +
        'against the new Playwright MCP version.',
    );
    process.exit(1);
  }
  list.splice(index, 1);
}
const offered = tools.filteredTools({ capabilities: ['vision', 'pdf', 'devtools'] }).find((t) => WITHHELD.includes(t.schema.name));
if (offered) {
  console.error(`[palaia-browser] ${offered.schema.name} is still offered; refusing to start.`);
  process.exit(1);
}
const requestList = list.find((tool) => tool.schema.name === 'browser_network_requests');
if (!requestList) {
  console.error(`[palaia-browser] Playwright MCP ${packageJSON.version} has no browser_network_requests tool; check mcp-server.cjs.`);
  process.exit(1);
}
requestList.schema.description = 'Returns a numbered list of up to 1000 most recent network requests of the page and of its ' +
  'service workers since loading the page: method, address without its parameters, and status.';

// Playwright MCP does not export its response class, so it is changed when the
// first tool call hands over an instance.
const adapted = new WeakSet();
function answerInline(response) {
  const proto = Object.getPrototypeOf(response);
  if (adapted.has(proto)) return;
  const { setIncludeFullSnapshot, _build, serialize } = proto;
  if ([setIncludeFullSnapshot, _build, serialize].some((method) => typeof method !== 'function')) {
    throw new Error(`Playwright MCP ${packageJSON.version} builds its answers differently; check mcp-server.cjs.`);
  }
  proto.setIncludeSnapshot = function () {
    setIncludeFullSnapshot.call(this);
  };
  proto._build = async function () {
    const sections = await _build.call(this);
    const events = sections.find((section) => section.title === 'Events');
    if (events) {
      events.content = events.content.map((line) =>
        line.startsWith('- New console entries: ')
          ? '- New console entries: call browser_console_messages to read them'
          : line,
      );
    }
    const notes = Object.entries(this.palaiaNotes || {})
      .filter(([, content]) => content.length)
      .map(([title, content]) => ({ title, content }));
    // Before the snapshot, which can be long.
    const at = sections.findIndex((section) => section.title.startsWith('Snapshot'));
    sections.splice(at < 0 ? sections.length : at, 0, ...notes);
    return sections;
  };
  proto.serialize = async function () {
    const result = await serialize.call(this);
    if (this.palaiaContent) result.content.push(...this.palaiaContent);
    return result;
  };
  adapted.add(proto);
}

function override(target, own) {
  return new Proxy(target, {
    get(object, key) {
      if (Object.hasOwn(own, key)) return own[key];
      const value = object[key];
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
function withoutParameters(address) {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!url || !/^(https?|wss?):$/.test(url.protocol)) return address.split(/[?#]/)[0];
  return `${url.origin}${url.pathname}${url.search ? '?(parameters withheld)' : ''}`;
}
/** The context as the request list sees it; its filter must not probe the parameters either. */
function guardRequests(context) {
  const guard = (entry) => ({ ...entry, request: override(entry.request, { url: () => withoutParameters(entry.request.url()) }) });
  const guardTab = (tab) => override(tab, { requests: async (all) => (await tab.requests(all)).map(guard) });
  return override(context, { ensureTab: async () => guardTab(await context.ensureTab()) });
}

// Tools after which the page may have changed or a download begun.
const ACTS = new Set([
  'browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_press_key', 'browser_select_option', 'browser_handle_dialog', 'browser_evaluate',
  'browser_wait_for', 'browser_snapshot', 'browser_tabs',
]);
// Those that commonly start one: their answer waits a moment for it.
const STARTS_DOWNLOAD = new Set(['browser_click', 'browser_press_key', 'browser_handle_dialog']);
const TAKES_FILES = new Set(['browser_file_upload', 'browser_drop']);

const PROBLEMS_FILE = process.env.PALAIA_BROWSER_PROBLEMS_FILE || '/tmp/runtime/route-problems.json';
/** Why the page the browser went to since `start` did not open, if the route proxy knows. */
function whyNot(start, address) {
  let problems;
  try {
    problems = JSON.parse(fs.readFileSync(PROBLEMS_FILE, 'utf8')).filter((problem) => problem.at >= start);
  } catch {
    return undefined;
  }
  const host = URL.canParse(address) ? new URL(address).hostname.replace(/^\[(.*)\]$/, '$1') : undefined;
  return (problems.findLast((problem) => problem.host === host) || problems.at(-1))?.text;
}

for (const tool of list) {
  const { handle } = tool;
  const { name } = tool.schema;
  tool.handle = async (context, params, response, signal) => {
    answerInline(response);
    files.before(context);
    if (TAKES_FILES.has(name) && params.paths) params = { ...params, paths: files.uploadPaths(params.paths) };
    if (name === 'browser_network_requests') context = guardRequests(context);
    if (!ACTS.has(name)) return handle(context, params, response, signal);

    const opens = name === 'browser_navigate';
    const start = Date.now();
    if (opens) signIn.navigating(context.currentTab());
    const navigation = opens ? await files.watchNavigation(await context.ensureTab()) : undefined;
    let failure;
    let isFile = false;
    try {
      await handle(context, params, response, signal);
    } catch (error) {
      failure = error;
      // An address that is a file: Chromium downloads it and stays on its page.
      isFile = opens && /Download is starting|net::ERR_ABORTED/.test(error.message) && await navigation.downloaded();
    } finally {
      navigation?.stop();
    }
    if (failure && !isFile) {
      const reason = /ERR_TUNNEL_CONNECTION_FAILED/.test(failure.message) && whyNot(start, params.url);
      if (reason) failure.message += `\nReason: ${reason}.`;
      throw failure;
    }
    const downloads = await files.news(context, {
      startMs: isFile ? 3000 : STARTS_DOWNLOAD.has(name) ? 300 : 0,
    });
    if (isFile) {
      if (!downloads.length) throw failure;
      response.addTextResult('The address is a file, which was downloaded. The page before it is still open.');
      response.setIncludeSnapshot();
    }
    // A click can lead to a page that does not open, too.
    const reason = /^chrome-error:/.test(context.currentTab()?.page.url() || '') && whyNot(start);
    response.palaiaNotes = {
      'Page not opened': reason ? [`- ${reason}.`] : [],
      Downloads: downloads,
      'Sign-in needed': await signIn.check(context.currentTab(), opens && !isFile ? params.url : undefined),
    };
  };
}
list.push(...files.tools.map((tool) => ({
  ...tool,
  handle: async (context, params, response) => {
    answerInline(response);
    files.before(context);
    await tool.handle(context, params, response);
  },
})));

const command = program.version('Version ' + packageJSON.version).name('Playwright MCP');
tools.decorateMCPCommand(command, packageJSON.version);
void program.parseAsync(process.argv);
