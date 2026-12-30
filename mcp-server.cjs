// Starts Playwright MCP as its own cli.js does, with two changes: one tool is
// withheld, and answers hold the page's content instead of links to files.
//
// 1. The withheld tool.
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
'use strict';

const WITHHELD = 'browser_run_code_unsafe';

const { program } = require('playwright-core/lib/utilsBundle');
const { tools } = require('playwright-core/lib/coreBundle');
const packageJSON = require('@playwright/mcp/package.json');

const list = tools.browserTools;
const index = Array.isArray(list) ? list.findIndex((tool) => tool.schema?.name === WITHHELD) : -1;
if (index < 0) {
  console.error(
    `[palaia-browser] Playwright MCP ${packageJSON.version} has no ${WITHHELD} tool where this ` +
      'launcher expects it; refusing to start rather than offer it. Check mcp-server.cjs ' +
      'against the new Playwright MCP version.',
  );
  process.exit(1);
}
list.splice(index, 1);
if (tools.filteredTools({ capabilities: ['vision', 'pdf', 'devtools'] }).some((t) => t.schema.name === WITHHELD)) {
  console.error(`[palaia-browser] ${WITHHELD} is still offered; refusing to start.`);
  process.exit(1);
}

// Playwright MCP does not export its response class, so it is changed when the
// first tool call hands over an instance.
const adapted = new WeakSet();
function answerInline(response) {
  const proto = Object.getPrototypeOf(response);
  if (adapted.has(proto)) return;
  const { setIncludeFullSnapshot, _build } = proto;
  if (typeof setIncludeFullSnapshot !== 'function' || typeof _build !== 'function') {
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
    return sections;
  };
  adapted.add(proto);
}
for (const tool of list) {
  const { handle } = tool;
  tool.handle = (context, params, response, signal) => {
    answerInline(response);
    return handle(context, params, response, signal);
  };
}

const command = program.version('Version ' + packageJSON.version).name('Playwright MCP');
tools.decorateMCPCommand(command, packageJSON.version);
void program.parseAsync(process.argv);
