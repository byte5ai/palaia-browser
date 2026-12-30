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
const { randomBytes } = require('node:crypto');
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

/** The files brought in, newest first. Each has a folder of its own. */
function broughtIn() {
  let ids = [];
  try {
    ids = fs.readdirSync(UPLOADS);
  } catch {
    return [];
  }
  return ids.flatMap((id) => entries(path.join(UPLOADS, id)).map((file) => ({ ...file, folder: id })))
    .sort((a, b) => b.mtime - a.mtime);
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

const withoutFragment = (url) => url.split('#')[0];

/**
 * Tells whether the address the tab was sent to became a download. Chromium
 * names the address each download came from; it has to be one this navigation
 * went through, so another download is not mistaken for it.
 */
async function watchNavigation(tab) {
  const visited = new Set();
  const downloaded = new Set();
  const { page } = tab;
  const onRequest = (request) => {
    if (request.isNavigationRequest()) visited.add(withoutFragment(request.url()));
  };
  let cdp;
  const start = async () => {
    cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    cdp.on('Page.downloadWillBegin', ({ frameId, url }) => {
      if (frameId === frameTree.frame.id) downloaded.add(withoutFragment(url));
    });
    await cdp.send('Page.enable');
  };
  page.on('request', onRequest);
  // Opening the page matters more than this, so it neither fails nor waits long.
  if (!tab.modalStates().length) await Promise.race([start().catch(() => {}), sleep(2000)]);
  const matches = () => [...downloaded].some((url) => visited.has(url));
  return {
    async downloaded() {
      for (let i = 0; i < 20 && !matches(); i++) await sleep(50);
      return matches();
    },
    stop() {
      page.off('request', onRequest);
      void cdp?.detach().catch(() => {});
    },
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
      `One call takes up to ${MAX_PART / 1e6} MB; bring in a larger file, up to ${MAX_UPLOAD / MB} MB, in parts with append_to.`,
    {
      name: z.string().describe('The file name the website sees, such as letter.pdf.'),
      content: z.string().describe('The file\'s content.'),
      encoding: z.enum(['text', 'base64']).default('text').describe('How content is given: as text, or base64 for any other file.'),
      append_to: z.string().optional().describe('For the second and later parts of a large file: the id from the answer to its first part. Encode each part on its own.'),
    },
    async (_context, params, response) => {
      const { name } = params;
      if (!name || name.startsWith('.') || Buffer.byteLength(name) > 200 || /[/\\\x00-\x1f\x7f]/.test(name)) {
        throw new Error('The name must be a plain file name, such as letter.pdf, without a folder.');
      }
      if (params.encoding === 'base64' && !/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(params.content)) throw new Error('The content is not valid base64.');
      const data = Buffer.from(params.content, params.encoding === 'base64' ? 'base64' : 'utf8');
      if (data.length > MAX_PART) throw new Error(`This part is ${size(data.length)}; one call takes up to ${MAX_PART / 1e6} MB. Send the file in parts with append_to.`);
      // A folder for each file: two AI apps may bring in files of the same name.
      const present = broughtIn();
      const begun = params.append_to ? present.find((file) => file.folder === params.append_to && file.name === name) : undefined;
      if (params.append_to && !begun) throw new Error(`No file named "${name}" with this id is there. Start again with its first part, without append_to.`);
      const whole = data.length + (begun?.size || 0);
      if (whole > MAX_UPLOAD) throw new Error(`The file is ${size(whole)}; at most ${size(MAX_UPLOAD)} can be brought in.`);
      let total = whole;
      for (const file of present) {
        if (file === begun) continue;
        total += file.size;
        if (total > MAX_UPLOADS) fs.rmSync(path.join(UPLOADS, file.folder), { recursive: true, force: true });
      }
      const id = begun?.folder || randomBytes(8).toString('hex');
      const target = path.join(UPLOADS, id, name);
      if (begun) {
        fs.appendFileSync(target, data);
      } else {
        fs.mkdirSync(path.dirname(target), { mode: 0o700 });
        fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
      }
      response.addTextResult(`${name} (${size(whole)}, id ${id}) is ready. Open the website's file chooser, then call browser_file_upload with paths [${JSON.stringify(target)}].`);
    }),
];

/** A bare name in an upload means a downloaded file; one brought in has a path. */
function uploadPaths(paths) {
  return paths.map((given) => (finished().some((file) => file.name === given) ? path.join(DOWNLOADS, given) : given));
}

// The owner downloads on the screen without any tool call.
prune();
setInterval(prune, 60_000).unref();

module.exports = { tools, before, news, uploadPaths, watchNavigation };
