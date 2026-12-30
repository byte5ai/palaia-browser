// The website for the file and sign-in checks of smoke-test.sh, run with the
// image's own node.
//
//   /              links to /invoice (a PDF sent as an attachment), and a
//                  sign-in box in the header, as many shops have
//   /inline.pdf    the same PDF without "attachment"
//   /upload        a form; the answer names the uploaded file and its content
//   /orders        only with a session, else a redirect to /login
//   /login         a user name and password form; it sets the session
//   /expire        ends the session
//   /denied        HTTP 401 with a plain page
//   /members       a redirect to /access, a sign-in page whose address does not
//                  say so
//   /once.pdf      the PDF the first time, then a page
//   /hang.pdf      the PDF the first time, then no answer
//   /empty         HTTP 204 after 3 seconds, so the page before it stays
//   /alert         a page that opens a dialog
// One port higher, the front page leads on: at 127.0.0.1 to /access, at
// localhost to /home, a start page with a sign-in box in its header.
import http from 'node:http';

const stream = 'BT /F1 24 Tf 40 100 Td (Invoice 4711 total 99 EUR) Tj ET';
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
];
let pdf = '%PDF-1.4\n';
const offsets = objects.map((body, i) => {
  const at = pdf.length;
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  return at;
});
const xref = pdf.length;
pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}` +
  `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

const login = '<form method="post" action="/login"><input name="u" autocomplete="username"><input name="p" type="password"><button>Go</button></form>';
const page = (res, title, body, status = 200, headers = {}) => {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(`<!DOCTYPE html><title>${title}</title>${body}`);
};

const seen = new Set();
const sendPdf = (res, headers = {}) => {
  res.writeHead(200, { 'content-type': 'application/pdf', ...headers });
  res.end(pdf);
};
const site = (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/') return page(res, 'shop', `${login}<a href="/invoice">Invoice</a>`);
  if (pathname === '/invoice' || pathname === '/inline.pdf') {
    return sendPdf(res, pathname === '/invoice' ? { 'content-disposition': 'attachment; filename="invoice 4711.pdf"' } : {});
  }
  if (pathname === '/once.pdf' || pathname === '/hang.pdf') {
    if (!seen.has(pathname)) {
      seen.add(pathname);
      return sendPdf(res, { 'cache-control': 'no-store' });
    }
    return pathname === '/once.pdf' ? page(res, 'gone', '<p>This link was used.</p>') : undefined;
  }
  if (pathname === '/empty') return setTimeout(() => res.writeHead(204).end(), 3000);
  if (pathname === '/alert') return page(res, 'alert', '<script>alert("palaia-dialog")</script><p>after</p>');
  if (pathname === '/members') return page(res, '', '', 302, { location: '/access' });
  if (pathname === '/access') return page(res, 'welcome', login);
  if (pathname === '/home') return page(res, 'home', `<header>${login}</header><p>Our offers</p>`);
  if (pathname === '/upload' && req.method === 'GET') {
    return page(res, 'upload', '<form method="post" enctype="multipart/form-data"><input type="file" name="f"><button>Send</button></form>');
  }
  if (pathname === '/upload') {
    const parts = [];
    req.on('data', (part) => parts.push(part));
    return req.on('end', () => {
      const body = Buffer.concat(parts).toString('latin1');
      const file = /filename="([^"]*)"[^]*?\r\n\r\n([^]*?)\r\n--/.exec(body) || [];
      page(res, 'uploaded', `<p>GOT ${file[1]} ${(file[2] || '').slice(0, 20).replace(/[<&]/g, '')}</p>`);
    });
  }
  if (pathname === '/orders') {
    if (/session=1/.test(req.headers.cookie || '')) return page(res, 'orders', '<p>YOUR ORDERS</p>');
    return page(res, '', '', 302, { location: '/login?next=/orders' });
  }
  if (pathname === '/login' && req.method === 'POST') {
    return page(res, '', '', 302, { location: '/orders', 'set-cookie': 'session=1; path=/' });
  }
  if (pathname === '/login') return page(res, 'welcome', login);
  if (pathname === '/expire') return page(res, 'expired', '<p>bye</p>', 200, { 'set-cookie': 'session=; path=/; max-age=0' });
  if (pathname === '/denied') return page(res, 'denied', '<p>no</p>', 401);
  return page(res, 'nothing', '', 404);
};
const port = Number(process.env.PORT || 8080);
http.createServer(site).listen(port);
http.createServer((req, res) => {
  if (req.url !== '/') return site(req, res);
  return page(res, '', '', 302, { location: req.headers.host.startsWith('localhost') ? '/home' : '/access' });
}).listen(port + 1);
