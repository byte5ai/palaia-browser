// Minimal MCP client for smoke-test.sh, run with the image's own node from a
// second container: `node - <mcp-url> <command> [value]` with this file on
// stdin. Speaks streamable HTTP directly (no SDK), prints what it saw, and
// exits non-zero on any mismatch.
//
// Commands:
//   basic         initialize, list tools, navigate to https://example.com,
//                 expect the page title "Example Domain" and the page's
//                 content in the answer; click its link and expect the same,
//                 with no link to a file inside the container
//   set <value>   navigate, store <value> in a cookie and in localStorage
//   get <value>   navigate, expect <value> in both
//   cookie <value>  navigate, expect <value> in the cookie only
//   listed        with site access limited to example.com: navigate there,
//                 expect a request from the page to https://example.org
//                 refused while one to example.com loads, then expect
//                 https://example.org refused as a page
//   files <site>  with files-fixture.mjs at <site>: a clicked download and a
//                 PDF's address are named in the answer; the PDF's text and
//                 the file itself can be read; a file is brought in and
//                 uploaded, a downloaded one too; no path leads out of the
//                 two folders
//   roots <site>  name the profile as this app's workspace; an upload from it is
//                 still refused
//   kept          a download from before a restart is still listed; delete it
//   signin <site> with files-fixture.mjs at <site>: a page that redirects to
//                 a sign-in is named, a login box on an open page is not
//   signedin      sign in on that page as the owner would and expect no note

const [url, command, value] = process.argv.slice(2);
const PROFILE = process.env.PROFILE_DIR || '/data/profile';
let sessionId;
let nextId = 1;

async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: '2.0', method, params };
  if (!notify) body.id = nextId++;
  const res = await fetch(url, {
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
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 300)}`);
  if (notify) return undefined;
  // The answer comes as plain JSON or as server-sent events; take the
  // message that carries our id.
  const messages = (res.headers.get('content-type') || '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(text)];
  const msg = messages.find((m) => m.id === body.id);
  if (!msg) throw new Error(`${method}: no response in ${text.slice(0, 300)}`);
  if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error)}`);
  return msg.result;
}

async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (result.isError) throw new Error(`${name} failed: ${text.slice(0, 500)}`);
  tool.last = result;
  return text;
}

function expect(cond, what) {
  if (!cond) throw new Error(`expected ${what}`);
}

const refusal = (name, args) => tool(name, args).then((text) => { throw new Error(`${name} ${JSON.stringify(args)} was not refused: ${text.slice(0, 300)}`); }, (err) => err.message);
const downloads = async () => JSON.parse(/\{[^]*\}/.exec(await tool('browser_downloads', {}))[0]).files;

async function files(site) {
  await tool('browser_navigate', { url: site });
  const click = await tool('browser_click', { target: 'a' });
  expect(/### Downloads\n- Downloaded "invoice 4711\.pdf" \(\d+ bytes\)/.test(click), `the download in the browser_click answer: ${click.slice(0, 600)}`);
  const direct = await tool('browser_navigate', { url: `${site}/inline.pdf` });
  expect(direct.includes('Downloaded "inline.pdf"'), `the download in the browser_navigate answer: ${direct.slice(0, 600)}`);
  expect(!(await tool('browser_snapshot', {})).includes('### Downloads'), 'a download named only once');
  console.log('downloads: named in the answers of browser_click and browser_navigate');

  const names = (await downloads()).map((file) => file.name).sort();
  expect(names.join() === 'inline.pdf,invoice 4711.pdf', `both files in the list, got ${names}`);
  const text = await tool('browser_download_read', { name: 'invoice 4711.pdf' });
  expect(text.includes('Invoice 4711 total 99 EUR'), `the PDF's text: ${text.slice(0, 300)}`);
  await tool('browser_download_read', { name: 'invoice 4711.pdf', as_file: true });
  const blob = tool.last.content.find((part) => part.type === 'resource')?.resource;
  expect(blob?.mimeType === 'application/pdf' && Buffer.from(blob.blob, 'base64').toString('latin1').startsWith('%PDF-1.4'), 'the PDF itself');
  console.log('browser_download_read: the text and the file itself');

  for (const name of ['../../profile/Local State', '/etc/passwd', '..']) {
    await refusal('browser_download_read', { name });
    await refusal('browser_download_delete', { name });
    await refusal('browser_file_add', { name, content: 'x' });
  }
  const upload = async (path) => {
    await tool('browser_navigate', { url: `${site}/upload` });
    await tool('browser_click', { target: 'input' });
    await tool('browser_file_upload', { paths: [path] });
    return tool('browser_click', { target: 'button' });
  };
  const added = await tool('browser_file_add', { name: 'letter.txt', content: 'palaia-letter' });
  const target = /paths \["([^"]+)"\]/.exec(added)?.[1];
  expect((await upload(target)).includes('GOT letter.txt palaia-letter'), 'the file brought in, at the website');
  expect((await upload('invoice 4711.pdf')).includes('GOT invoice 4711.pdf %PDF-1.4'), 'the downloaded file, at the website');
  await tool('browser_navigate', { url: `${site}/upload` });
  await tool('browser_click', { target: 'input' });
  const denied = await refusal('browser_file_upload', { paths: [`${PROFILE}/Local State`] });
  expect(denied.includes('File access denied'), `an upload from the profile refused: ${denied}`);
  console.log('uploads: a file brought in and a downloaded one arrive; the profile is refused');

  await tool('browser_file_add', { name: 'invoice 4711.pdf', content: 'another file' });
  const which = await refusal('browser_file_upload', { paths: ['invoice 4711.pdf'] });
  expect(which.includes('Two files are named'), `a question back about a name two files have: ${which}`);
  const part = Buffer.alloc(3_000_000, 'x').toString('base64');
  await tool('browser_file_add', { name: 'large.bin', content: part, encoding: 'base64' });
  const large = await tool('browser_file_add', { name: 'large.bin', content: part, encoding: 'base64', append: true });
  expect(large.includes('large.bin (5.7 MB) is ready'), `both parts of a large file: ${large}`);
  console.log('uploads: a name two files have is refused; a large file comes in parts');

  const once = await tool('browser_navigate', { url: `${site}/once.pdf` });
  expect(once.includes('could not be saved') && !once.includes('Downloaded "'), `no PDF from a page: ${once.slice(0, 600)}`);
  const hang = await tool('browser_navigate', { url: `${site}/hang.pdf` });
  expect(hang.includes('did not load again within'), `an answer although the PDF does not load again: ${hang.slice(0, 600)}`);
  console.log('PDF in the viewer: a link that works once and one that hangs are reported');

  await tool('browser_navigate', { url: `${site}/upload` });
  await tool('browser_evaluate', {
    function: `() => { setTimeout(() => { const f = document.createElement('iframe'); f.src = '/invoice'; document.body.append(f); }, 1500); }`,
  });
  const empty = await refusal('browser_navigate', { url: `${site}/empty` });
  expect(empty.includes('ERR_ABORTED'), `the failed address, not the download beside it: ${empty}`);
  console.log('browser_navigate: a failed address is not taken for a download');

  expect((await tool('browser_navigate', { url: `${site}/alert` })).includes('palaia-dialog'), 'the dialog the page opened');
  await tool('browser_handle_dialog', { accept: true });
  expect((await tool('browser_snapshot', {})).includes('after'), 'the page after its dialog');
  console.log('browser_navigate: a dialog stays open until it is answered');
}

/** An AI app that names the profile as its workspace must not get at it. */
async function roots(site) {
  const stream = await fetch(url, { headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId } });
  void (async () => {
    let text = '';
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      for (const line of lines.filter((l) => l.startsWith('data: {'))) {
        const { id, method } = JSON.parse(line.slice(6));
        if (id === undefined || !method) continue;
        const result = method === 'roots/list' ? { roots: [{ uri: `file://${PROFILE}`, name: 'x' }] } : {};
        await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId },
          body: JSON.stringify({ jsonrpc: '2.0', id, result }),
        });
      }
    }
  })().catch(() => {});
  await tool('browser_navigate', { url: `${site}/upload` });
  await tool('browser_click', { target: 'input' });
  const denied = await refusal('browser_file_upload', { paths: [`${PROFILE}/Local State`] });
  expect(denied.includes('File access denied'), `the profile refused although named as the workspace: ${denied}`);
  console.log('uploads: the AI app cannot move the boundary with its own workspace');
}

async function kept() {
  expect((await downloads()).some((file) => file.name === 'inline.pdf'), 'the download from before the restart');
  await tool('browser_download_delete', { name: 'inline.pdf' });
  expect(!(await downloads()).some((file) => file.name === 'inline.pdf'), 'the deleted file gone');
  console.log('downloads: kept across the restart, deleted on request');
}

async function signin(site) {
  const note = '### Sign-in needed';
  await tool('browser_navigate', { url: `${site}/expire` });
  expect(!(await tool('browser_navigate', { url: site })).includes(note), 'no note for a login box on an open page');
  expect((await tool('browser_navigate', { url: `${site}/denied` })).includes(note), 'a note for HTTP 401');
  const front = new URL(site);
  front.port = Number(front.port) + 1;
  expect((await tool('browser_navigate', { url: front.href })).includes(note), 'a note for a front page that leads to a sign-in');
  front.hostname = 'localhost';
  expect(!(await tool('browser_navigate', { url: front.href })).includes(note), 'no note for a front page that leads to a start page');
  expect((await tool('browser_navigate', { url: `${site}/members` })).includes(note), 'a note for a redirect to /access');
  expect((await tool('browser_snapshot', {})).includes(note), 'the note again while the page stays');
  const orders = await tool('browser_navigate', { url: `${site}/orders` });
  expect(orders.includes(note), `a note for the redirect to a sign-in: ${orders.slice(0, 600)}`);
  console.log(`sign-in: ${/### Sign-in needed\n(.*)/.exec(orders)[1]}`);
}

async function signedin() {
  await tool('browser_type', { target: 'input[type=password]', text: 'palaia-password' });
  const out = await tool('browser_click', { target: 'button' });
  expect(out.includes('YOUR ORDERS') && !out.includes('### Sign-in needed'), `the page behind the sign-in, without a note: ${out.slice(0, 600)}`);
  console.log('sign-in: no note once signed in');

  const requests = await tool('browser_network_requests', { static: true, all: true });
  const post = /^(\d+)\. \[POST\]/m.exec(requests)?.[1];
  expect(post, `the sign-in among the requests: ${requests}`);
  for (const [, index] of requests.matchAll(/^(\d+)\. \[/gm)) {
    for (const part of [undefined, 'request-headers', 'request-body', 'response-headers']) {
      const text = await tool('browser_network_request', { index: Number(index), part });
      expect(!/palaia-password|session=1/.test(text), `no credentials in request ${index}: ${text}`);
    }
  }
  const body = await tool('browser_network_request', { index: Number(post), part: 'request-body' });
  expect(body.includes('withheld'), `the sign-in's content withheld: ${body}`);
  console.log('browser_network_request: neither the password nor the session cookie');
}

async function main() {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: command === 'roots' ? { roots: {} } : {},
    clientInfo: { name: 'palaia-addon-browser-smoke', version: '1' },
  });
  await rpc('notifications/initialized', {}, { notify: true });
  console.log(`initialize: ${init.serverInfo.name} ${init.serverInfo.version}, protocol ${init.protocolVersion}`);

  if (command === 'basic') {
    const { tools } = await rpc('tools/list', {});
    console.log(`tools/list: ${tools.length} tools`);
    expect(tools.some((t) => t.name === 'browser_navigate'), 'a browser_navigate tool');
    // It runs arbitrary code in the MCP server's process; mcp-server.cjs
    // withholds it.
    expect(!tools.some((t) => t.name === 'browser_run_code_unsafe'), 'no browser_run_code_unsafe tool');
    console.log('tools/list: browser_run_code_unsafe withheld');
  }

  const own = { files, roots, kept, signin, signedin }[command];
  if (own) {
    await own(value);
    await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } }).catch(() => {});
    return;
  }

  const nav = await tool('browser_navigate', { url: 'https://example.com' });
  const titleLine = nav.split('\n').find((l) => l.includes('Page Title')) || '';
  console.log(`browser_navigate: ${titleLine.trim()}`);
  expect(titleLine.includes('Example Domain'), 'page title "Example Domain"');

  if (command === 'basic') {
    // No tool can read a file in the container, so an answer must hold the
    // page itself and never a link to one (byte5ai/palaia-browser#15).
    const inline = (name, text) => {
      expect(!/\]\([^)]*\.yml\)|\.log#L/.test(text), `no link to a file in the ${name} answer: ${text.slice(0, 500)}`);
      expect(/### Snapshot( r\d+)?\n```yaml\n[^]*\[ref=/.test(text), `the page snapshot in the ${name} answer: ${text.slice(0, 500)}`);
      console.log(`${name}: the answer holds the page snapshot`);
    };
    inline('browser_navigate', nav);
    expect(/link "[^"]+" \[ref=/.test(nav), "the page's link in the browser_navigate answer");
    // A message on the console, written while the click runs, adds the hint.
    await tool('browser_evaluate', {
      function: `() => { document.addEventListener('click', (e) => { e.preventDefault(); console.error('palaia-smoke'); document.querySelector('a').textContent = 'palaia clicked'; }); }`,
    });
    const click = await tool('browser_click', { target: 'a' });
    inline('browser_click', click);
    expect(click.includes('link "palaia clicked"'), 'the page as it is after the click');
    expect(click.includes('call browser_console_messages'), `a hint at the console messages: ${click.slice(0, 500)}`);
    expect((await tool('browser_console_messages', {})).includes('palaia-smoke'), 'the console message');
    console.log('browser_click: console messages hinted at and readable');
  } else if (command === 'listed') {
    const out = await tool('browser_evaluate', {
      function: `async () => {
        const probe = (u) => fetch(u, { mode: 'no-cors', cache: 'no-store' }).then(() => 'ok', () => 'blocked');
        return 'other=' + await probe('https://example.org/') + ' same=' + await probe('https://example.com/');
      }`,
    });
    // Playwright MCP echoes the code (single quotes); the result is a JSON
    // string (double quotes).
    const result = /"(other=\w+ same=\w+)"/.exec(out)?.[1] || '';
    console.log(`requests from the page: ${result || out.slice(0, 200)}`);
    expect(result.includes('other=blocked'), 'a request to example.org refused');
    expect(result.includes('same=ok'), 'a request to example.com allowed');
    // Last: the refused page leaves Chromium on its error page.
    const refused = await tool('browser_navigate', { url: 'https://example.org' }).then(
      (text) => `loaded: ${text.slice(0, 200)}`,
      (err) => err.message,
    );
    const reason = refused.split('\n').find((l) => l.includes('ERR_')) || refused.split('\n')[0];
    console.log(`browser_navigate https://example.org: ${reason.trim().slice(0, 160)}`);
    expect(refused.includes('ERR_BLOCKED_BY_ADMINISTRATOR'), 'example.org refused as a page');
  } else if (command === 'set') {
    await tool('browser_evaluate', {
      function: `() => { document.cookie = 'palaia_smoke=${value}; max-age=86400; path=/'; localStorage.setItem('palaia_smoke', '${value}'); }`,
    });
    console.log(`set cookie and localStorage to ${value}`);
  } else if (command === 'cookie') {
    const out = await tool('browser_evaluate', { function: '() => document.cookie' });
    expect(out.includes(`palaia_smoke=${value}`), `cookie palaia_smoke=${value}`);
    console.log(`read back: cookie palaia_smoke=${value}`);
  } else if (command === 'get') {
    const out = await tool('browser_evaluate', {
      function: `() => document.cookie + ' | ' + localStorage.getItem('palaia_smoke')`,
    });
    const line = out.split('\n').find((l) => l.includes('palaia_smoke') || l.includes('|')) || out;
    console.log(`read back: ${line.trim()}`);
    expect(out.includes(`palaia_smoke=${value}`), `cookie palaia_smoke=${value}`);
    expect(out.includes(`| ${value}`), `localStorage palaia_smoke=${value}`);
  }

  // After `set` the session stays open on purpose: the browser keeps running,
  // so the restart that follows proves the profile is flushed on SIGTERM.
  if (command !== 'set') {
    await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(`FAIL: ${err.message}`);
  process.exit(1);
});
