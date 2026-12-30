// Files going in and out of the browser (byte5ai/palaia-browser#14).
//
// Chromium saves every download to DOWNLOADS (managed policy, written by the
// entrypoint), whether an AI app or the owner on the screen started it.
// Playwright MCP attaches without taking over downloads and never mentions
// them, so this module does: answers name each new file, and four tools list,
// read and delete the files and bring one in for an upload form.
//
// A tool takes a file by its name in the list, never by a path, and symbolic
// links are not files here, so nothing outside these two folders can be read.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { z } = require('playwright-core/lib/utilsBundle');

const ROOT = process.env.PALAIA_BROWSER_FILES || '/data/files';
const DOWNLOADS = path.join(ROOT, 'downloads');
const UPLOADS = path.join(ROOT, 'uploads');

const MB = 1024 * 1024;
// The oldest downloads go when there are more than these.
const MAX_FILES = 100;
const MAX_TOTAL = 500 * MB;
// What one answer may carry.
const MAX_TEXT = 50_000;
const MAX_IMAGE = 5 * MB;
const MAX_WHOLE_FILE = 20 * MB;
const MAX_UPLOAD = 20 * MB;
// Playwright MCP refuses a request of more than 4 MB, and base64 needs a third
// more than the file has. A larger file comes in parts.
const MAX_PART = 3_000_000;
// The oldest files brought in go when they take more than this.
const MAX_UPLOADS = 100 * MB;
// How long the PDF a tab shows may take to load again.
const PDF_MS = 20_000;
// How long an answer waits for a download that is still running.
const FINISH_MS = 10_000;

const TYPES = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.txt': 'text/plain', '.csv': 'text/csv',
  '.html': 'text/html', '.htm': 'text/html', '.md': 'text/markdown', '.xml': 'application/xml',
  '.json': 'application/json', '.ics': 'text/calendar', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const typeOf = (name) => TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
const isPartial = (name) => name.endsWith('.crdownload');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < MB ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / MB).toFixed(1)} MB`;
}

/** The regular files in `dir`, newest first; Chromium's unfinished ones too. */
function entries(dir) {
  const found = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return found;
  }
  for (const name of names) {
    // Chromium's own bookkeeping, such as ".org.chromium.Chromium.x1y2z3".
    if (name.startsWith('.')) continue;
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isFile()) found.push({ name, size: stat.size, mtime: stat.mtimeMs, id: `${stat.ino}:${stat.mtimeMs}:${name}` });
    } catch {
      // Renamed or deleted meanwhile.
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}
const finished = () => entries(DOWNLOADS).filter((file) => !isPartial(file.name));
const partial = () => entries(DOWNLOADS).filter((file) => isPartial(file.name));

function find(name) {
  const file = finished().find((candidate) => candidate.name === name);
  if (!file) throw new Error(`No downloaded file is named "${name}". Call browser_downloads for the names.`);
  return { ...file, path: path.join(DOWNLOADS, file.name) };
}

/** Keeps the newest downloads within the limits; the newest one always stays. */
function prune() {
  let total = 0;
  finished().forEach((file, index) => {
    total += file.size;
    if (index > 0 && (index >= MAX_FILES || total > MAX_TOTAL)) {
      fs.rmSync(path.join(DOWNLOADS, file.name), { force: true });
      console.error('[palaia-browser] downloads: removed the oldest file to stay within the limits');
    }
  });
}

// What each connected AI app has been told about, by its Playwright context.
const told = new WeakMap();

/** Called before a tool runs: files that are already there are not news. */
function before(context) {
  if (!told.has(context)) told.set(context, { done: new Set(finished().map((file) => file.id)), running: new Set() });
}

/** Lines about the downloads that began or ended since the last answer. */
async function news(context, { startMs = 0 } = {}) {
  const known = told.get(context);
  const fresh = () => finished().filter((file) => !known.done.has(file.id));
  const running = () => partial().filter((file) => !known.running.has(file.name));
  // Chromium creates the file a moment after the website's answer arrives. One
  // that takes longer is named in the next answer.
  const start = Date.now();
  while (Date.now() - start < startMs && !fresh().length && !running().length) await sleep(50);
  while (startMs && running().length && Date.now() - start < startMs + FINISH_MS) await sleep(100);
  const lines = [];
  for (const file of fresh()) {
    known.done.add(file.id);
    lines.push(`- Downloaded ${JSON.stringify(file.name)} (${size(file.size)}). Read it with browser_download_read.`);
  }
  for (const file of running()) {
    known.running.add(file.name);
    lines.push(
      `- A download has not finished (${size(file.size)} so far). It is still running, or Chromium waits for the ` +
        "owner to confirm it on the browser's screen. Call browser_downloads to check.",
    );
  }
  if (lines.length) prune();
  return lines;
}

/** A name for a new file in the downloads folder that no other file has. */
function freeName(wanted) {
  const { name, ext } = path.parse(wanted.replace(/[/\\\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').slice(-150) || 'document.pdf');
  for (let i = 0; ; i++) {
    const free = `${name}${i ? ` (${i})` : ''}${ext}`;
    if (!fs.existsSync(path.join(DOWNLOADS, free))) return free;
  }
}

/**
 * Chromium shows a PDF in its viewer, whose content no snapshot holds. Saves
 * the PDF the tab shows as well, once. It is loaded again by the browser
 * itself, so with the owner's sign-in and through the same route.
 */
const saved = new WeakMap();
/** Whether the file is a PDF; the format allows a little before its mark. */
function isPdf(file) {
  const head = Buffer.alloc(1024);
  const from = fs.openSync(file, 'r');
  try {
    return head.subarray(0, fs.readSync(from, head, 0, head.length, 0)).includes('%PDF-');
  } finally {
    fs.closeSync(from);
  }
}

async function savePdf(tab) {
  if (!tab || tab.modalStates().length) return;
  const url = tab.page.url();
  if (saved.get(tab) === url) return;
  saved.delete(tab);
  const type = await Promise.race([tab.page.evaluate(() => document.contentType).catch(() => ''), sleep(2000)]);
  if (type !== 'application/pdf') return;
  saved.set(tab, url);
  let cdp;
  let out;
  let temporary;
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`it did not load again within ${PDF_MS / 1000} seconds`)), PDF_MS);
  });
  expired.catch(() => {});
  const send = (method, params) => Promise.race([cdp.send(method, params), expired]);
  try {
    cdp = await tab.page.context().newCDPSession(tab.page);
    const { frameTree } = await send('Page.getFrameTree');
    const { resource } = await send('Network.loadNetworkResource', {
      frameId: frameTree.frame.id, url, options: { disableCache: false, includeCredentials: true },
    });
    if (!resource.success) throw new Error(resource.netErrorName || `HTTP ${resource.httpStatusCode}`);
    temporary = path.join(DOWNLOADS, `.viewed-${process.pid}-${Date.now()}`);
    out = fs.openSync(temporary, 'wx', 0o600);
    let total = 0;
    for (let eof = false; !eof; ) {
      const part = await send('IO.read', { handle: resource.stream, size: MB });
      const data = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
      total += data.length;
      if (total > 50 * MB) throw new Error('larger than 50 MB');
      fs.writeSync(out, data);
      eof = part.eof;
    }
    // A link that works once answers the second time with something else.
    if (!isPdf(temporary)) throw new Error('the website did not send the PDF a second time');
    let name = '';
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop());
    } catch {
      // Not decodable: the fallback name.
    }
    if (!name) name = 'document';
    fs.renameSync(temporary, path.join(DOWNLOADS, freeName(/\.pdf$/i.test(name) ? name : `${name}.pdf`)));
  } catch (error) {
    if (temporary) fs.rmSync(temporary, { force: true });
    return `- This page is a PDF, which could not be saved to be read: ${error.message}`;
  } finally {
    clearTimeout(timer);
    if (out !== undefined) fs.closeSync(out);
    // Ends what is still loading. Not waited for: it may be what hangs.
    void cdp?.detach().catch(() => {});
  }
}

/**
 * Tells whether the tab's own navigation became a download. Chromium reports it
 * for the frame, so a download running elsewhere is not mistaken for it.
 */
async function watchNavigation(tab) {
  let began = false;
  let cdp;
  const start = async () => {
    cdp = await tab.page.context().newCDPSession(tab.page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    cdp.on('Page.downloadWillBegin', ({ frameId }) => { began ||= frameId === frameTree.frame.id; });
    await cdp.send('Page.enable');
  };
  // Opening the page matters more than this, so it neither fails nor waits long.
  if (!tab.modalStates().length) await Promise.race([start().catch(() => {}), sleep(2000)]);
  return {
    async downloaded() {
      for (let i = 0; i < 20 && !began; i++) await sleep(50);
      return began;
    },
    stop: () => void cdp?.detach().catch(() => {}),
  };
}

function pdfText(file) {
  return new Promise((resolve, reject) => {
    execFile('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'],
      { timeout: 30_000, maxBuffer: 50 * MB, encoding: 'utf8' },
      (error, stdout) => (error ? reject(new Error('The text of this PDF cannot be read (damaged, or protected by a password).')) : resolve(stdout)));
  });
}

/** The file's text, or undefined if it is not text. */
function plainText(data) {
  if (data.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    // Older exports, such as bank statements in CSV, are often Windows-1252.
    const text = new TextDecoder('windows-1252').decode(data);
    // eslint-disable-next-line no-control-regex
    return /[\x00-\x08\x0e-\x1f\x80-\x9f]/.test(text) ? undefined : text;
  }
}

const tool = (name, title, type, description, shape, handle) => ({
  capability: 'core',
  schema: { name, title, description, inputSchema: z.object(shape), type },
  handle,
});

const nameField = z.string().describe('The file\'s name as browser_downloads lists it.');

const tools = [
  tool('browser_downloads', 'List downloaded files', 'readOnly',
    'List the files downloaded in this browser, newest first, as JSON: name, size in bytes, type, time. ' +
      'Files downloaded by the owner on the browser\'s screen are included.',
    {},
    async (_context, _params, response) => {
      const files = finished().map((file) => ({
        name: file.name, size: file.size, type: typeOf(file.name), downloaded_at: new Date(file.mtime).toISOString(),
      }));
      response.addTextResult(JSON.stringify({ files, unfinished: partial().length }, null, 2));
    }),
  tool('browser_download_read', 'Read a downloaded file', 'readOnly',
    'Read a file downloaded in this browser: the text of a PDF or text file, or an image. ' +
      'With as_file the unchanged file itself is returned as an embedded resource.',
    {
      name: nameField,
      offset: z.number().int().min(0).optional().describe('Where to go on in a long text, in characters.'),
      as_file: z.boolean().optional().describe('Return the file itself instead of its text. Only for apps that can take a file from a tool result.'),
    },
    async (_context, params, response) => {
      const file = find(params.name);
      const type = typeOf(file.name);
      if (params.as_file) {
        if (file.size > MAX_WHOLE_FILE) throw new Error(`The file is ${size(file.size)}; at most ${size(MAX_WHOLE_FILE)} can be handed over.`);
        response.addTextResult(`${file.name} (${size(file.size)}, ${type})`);
        response.palaiaContent = [{
          type: 'resource',
          resource: { uri: `palaia-browser://downloads/${encodeURIComponent(file.name)}`, mimeType: type, blob: fs.readFileSync(file.path).toString('base64') },
        }];
        return;
      }
      if (type.startsWith('image/')) {
        if (file.size > MAX_IMAGE) throw new Error(`The image is ${size(file.size)}; at most ${size(MAX_IMAGE)} can be shown.`);
        response.addTextResult(`${file.name} (${size(file.size)})`);
        await response.registerImageResult(fs.readFileSync(file.path), type.slice('image/'.length));
        return;
      }
      if (file.size > 50 * MB) throw new Error(`The file is ${size(file.size)}, too large to read.`);
      const text = type === 'application/pdf' ? await pdfText(file.path) : plainText(fs.readFileSync(file.path));
      if (text === undefined) {
        throw new Error(`${file.name} (${type}) holds no text to read. Call again with as_file if you can take the file itself.`);
      }
      if (!text.trim()) {
        response.addTextResult(`${file.name} (${size(file.size)}) holds no text${type === 'application/pdf' ? '; its pages are probably scanned images' : ''}.`);
        return;
      }
      const start = params.offset || 0;
      const end = Math.min(text.length, start + MAX_TEXT);
      response.addTextResult(`${file.name} (${size(file.size)}), characters ${start} to ${end} of ${text.length}` +
        `${end < text.length ? `; go on with offset ${end}` : ''}:\n\n${text.slice(start, end)}`);
    }),
  tool('browser_download_delete', 'Delete a downloaded file', 'destructive',
    'Delete a file downloaded in this browser. It cannot be restored.',
    { name: nameField },
    async (_context, params, response) => {
      const file = find(params.name);
      fs.rmSync(file.path);
      response.addTextResult(`Deleted ${file.name}.`);
    }),
  tool('browser_file_add', 'Bring in a file to upload', 'action',
    'Bring a file into the browser, to be chosen in a website\'s upload form. Returns the path that ' +
      'browser_file_upload and browser_drop take. Downloaded files need no such step: pass their name there. ' +
      `One call takes up to ${MAX_PART / 1e6} MB; bring in a larger file, up to ${MAX_UPLOAD / MB} MB, in parts with append.`,
    {
      name: z.string().describe('The file name the website sees, such as letter.pdf.'),
      content: z.string().describe('The file\'s content.'),
      encoding: z.enum(['text', 'base64']).default('text').describe('How content is given: as text, or base64 for any other file.'),
      append: z.boolean().optional().describe('Add the content to the end of the file brought in before under this name. Encode each part on its own.'),
    },
    async (_context, params, response) => {
      const { name } = params;
      if (!name || name.startsWith('.') || Buffer.byteLength(name) > 200 || /[/\\\x00-\x1f\x7f]/.test(name)) {
        throw new Error('The name must be a plain file name, such as letter.pdf, without a folder.');
      }
      if (params.encoding === 'base64' && !/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(params.content)) throw new Error('The content is not valid base64.');
      const data = Buffer.from(params.content, params.encoding === 'base64' ? 'base64' : 'utf8');
      const present = entries(UPLOADS);
      const begun = params.append ? present.find((file) => file.name === name) : undefined;
      if (params.append && !begun) throw new Error(`No file named "${name}" was brought in before. Send its first part without append.`);
      const whole = data.length + (begun?.size || 0);
      if (whole > MAX_UPLOAD) throw new Error(`The file is ${size(whole)}; at most ${size(MAX_UPLOAD)} can be brought in.`);
      let total = whole;
      for (const file of present) {
        if (file.name === name) continue;
        total += file.size;
        if (total > MAX_UPLOADS) fs.rmSync(path.join(UPLOADS, file.name), { force: true });
      }
      const target = path.join(UPLOADS, name);
      if (begun) {
        fs.appendFileSync(target, data);
      } else {
        fs.rmSync(target, { force: true });
        fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
      }
      response.addTextResult(`${name} (${size(whole)}) is ready. Open the website's file chooser, then call browser_file_upload with paths [${JSON.stringify(target)}].`);
    }),
];

/**
 * A bare name in an upload means a downloaded file or one brought in. If both
 * exist, the AI app has to say which: a wrong guess sends the wrong file.
 */
function uploadPaths(paths) {
  return paths.map((given) => {
    if (path.basename(given) !== given) return given;
    const found = [DOWNLOADS, UPLOADS]
      .filter((dir) => entries(dir).some((file) => file.name === given && !isPartial(given)))
      .map((dir) => path.join(dir, given));
    if (found.length > 1) {
      throw new Error(`Two files are named "${given}". Pass the path of the one to upload: ${found[0]} was downloaded, ${found[1]} was brought in.`);
    }
    return found[0] || given;
  });
}

// The owner downloads on the screen without any tool call.
prune();
setInterval(prune, 60_000).unref();

module.exports = { tools, before, news, savePdf, uploadPaths, watchNavigation };
