const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Create .env with strong random secrets on first run — unless the secrets already come from the
// environment (containers/Kubernetes Secrets), where the file system is read-only.
const ENV_PATH = path.join(__dirname, '..', '.env');
if (!fs.existsSync(ENV_PATH) && !(process.env.JWT_SECRET && process.env.APP_SECRET)) {
  const rnd = (n) => crypto.randomBytes(n).toString('base64url');
  fs.writeFileSync(ENV_PATH, [
    'PORT=3000',
    `JWT_SECRET=${rnd(48)}`,
    `APP_SECRET=${rnd(48)}`,
    'ADMIN_USER=admin',
    `ADMIN_PASSWORD=${rnd(12)}`,
    'GEMINI_API_KEY=',
    'GEMINI_MODEL=gemini-3.8-flash',
    '# Set to true when serving over HTTPS (required in production)',
    'SECURE_COOKIES=false',
    '# Set to 1 when running behind a reverse proxy or Cloudflare Tunnel',
    'TRUST_PROXY=0',
    '# 127.0.0.1 = reachable only through the tunnel/proxy; 0.0.0.0 = whole network (exam-hall LAN)',
    'HOST=0.0.0.0',
    '',
  ].join('\n'));
  console.log('Created .env with random secrets. Admin password is in .env (ADMIN_PASSWORD).');
}
require('dotenv').config({ path: ENV_PATH });
for (const k of ['JWT_SECRET', 'APP_SECRET']) {
  if (!process.env[k] || process.env[k].length < 32) {
    console.error(`${k} must be set in .env (at least 32 characters).`);
    process.exit(1);
  }
}

const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { db, get } = require('./db');
const { seed } = require('./seed');
const { csrfGuard, HttpError, verify } = require('./security');
const traffic = require('./traffic');

seed();
require('./crm').startWorker();
require('./fx').start(); // daily dollar rate for the AI cost reports

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', Number(process.env.TRUST_PROXY) || 0);

// Behind Cloudflare plus another proxy (e.g. Traefik in Kubernetes), X-Forwarded-For only shows the last hop.
// Cloudflare's edge puts the visitor's real address in CF-Connecting-IP; with CLIENT_IP_HEADER=cf-connecting-ip
// it is used as req.ip, so rate limits and logs work per candidate. Only enable where all traffic comes via Cloudflare.
const CLIENT_IP_HEADER = (process.env.CLIENT_IP_HEADER || '').toLowerCase();
if (CLIENT_IP_HEADER) {
  app.use((req, res, next) => {
    const ip = (req.get(CLIENT_IP_HEADER) || '').trim();
    if (/^[0-9a-f:.]{3,45}$/i.test(ip)) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
    next();
  });
}

// A visitor on plain http:// (Cloudflare reports the scheme in CF-Visitor) is sent to https://: secure cookies and the
// camera only work there. Requests without the header (probes, port-forward) are untouched.
app.use((req, res, next) => {
  const v = req.get('cf-visitor');
  if (v && /"scheme"\s*:\s*"http"/.test(v) && (req.method === 'GET' || req.method === 'HEAD')) {
    // The Host header itself (Cloudflare only routes our own domain here); never X-Forwarded-Host, which a client can set.
    const host = String(req.headers.host || '').toLowerCase();
    if (/^[a-z0-9.-]+$/.test(host)) return res.redirect(301, `https://${host}${req.originalUrl}`);
  }
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // wasm-unsafe-eval lets the browser compile the in-browser proctoring detector (MediaPipe WebAssembly) served
      // from our own origin; it does not allow eval() of JavaScript.
      scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      // The exam page streams the camera to the live monitor over a WebSocket on this same host.
      connectSrc: ["'self'", (req) => `wss://${String(req.headers.host || '').replace(/[^\w.:-]/g, '')}`],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'no-referrer' },
}));
app.use((req, res, next) => {
  // Camera and microphone are used only by our own pages, for AI-proctored online exams.
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=()');
  next();
});

// A whole exam hall, hostel or mobile network can reach us from one public IP, so API traffic is counted per
// signed-in candidate/admin (600 requests a minute each, far above normal use) and only anonymous traffic per IP.
app.use(cookieParser());
const sessionKey = (req) => {
  if (req.klLimitKey !== undefined) return req.klLimitKey;
  const stu = verify(req.cookies?.kl_stu);
  const adm = stu && stu.role === 'student' ? null : verify(req.cookies?.kl_admin);
  req.klLimitKey = stu && stu.role === 'student' ? `stu:${stu.sid}` : adm && adm.role === 'admin' ? `adm:${adm.sub}` : null;
  return req.klLimitKey;
};
// Bandwidth per candidate for the live monitor (bytes in/out of every API request).
app.use('/api', traffic.middleware(sessionKey));
app.use('/api', rateLimit({
  windowMs: 60000, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => sessionKey(req) || `ip:${ipKeyGenerator(req.ip)}`,
  limit: (req) => (sessionKey(req) ? 600 : 6000),
  message: { error: 'Too many requests. Please wait a moment.' },
}));
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
// Edmission CRM partner API: server-to-server, signed requests (its own JSON parser keeps the raw body for the
// signature, and it needs no CSRF header). Mounted before the browser API's parser and CSRF guard.
app.use('/api/v1/partner', require('./routes/partner'));
// Student / spot list uploads carry the Excel file (base64): up to 50,000 rows, so they get a larger body limit.
const LIST_UPLOAD = /^\/api\/admin\/tests\/\d+\/(students|spot)\/import$/;
const jsonBig = express.json({ limit: '20mb' }), jsonSmall = express.json({ limit: '5mb' });
app.use((req, res, next) => (LIST_UPLOAD.test(req.path) ? jsonBig : jsonSmall)(req, res, next));
app.use('/api', csrfGuard);

// For uptime monitors / Cloudflare health checks. Reveals nothing beyond "up and the database answers".
app.get('/api/health', (req, res) => {
  try {
    get('SELECT 1 AS ok');
    res.json({ ok: true, uptime_sec: Math.round(process.uptime()) });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.use('/api/admin', require('./routes/admin'));
app.use('/api/student', require('./routes/student'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Third-party renderers are served from our own origin so the strict CSP needs no CDN.
const NM = path.join(__dirname, '..', 'node_modules');
const PUBLIC = path.join(__dirname, '..', 'public');
const VENDOR = {
  '/vendor/katex/': path.join(NM, 'katex', 'dist'),
  '/vendor/smiles-drawer/': path.join(NM, 'smiles-drawer', 'dist'),
  '/vendor/dompurify/': path.join(NM, 'dompurify', 'dist'),
  '/vendor/mediapipe/': path.join(NM, '@mediapipe', 'tasks-vision'),
};

// Cache busting: pages are served with every local script/stylesheet URL stamped with a hash of the file
// (register.js?v=3fa2…). A proxy or browser may keep JS/CSS for hours (Cloudflare's Browser Cache TTL overrides
// max-age=0), so after a release a changed file must get a new URL; pages themselves are never cached.
const assetFile = (url) => {
  const prefix = Object.keys(VENDOR).find((p) => url.startsWith(p));
  return prefix ? path.join(VENDOR[prefix], url.slice(prefix.length)) : path.join(PUBLIC, url);
};
// Proctoring detector files (MediaPipe engine + models, ~18.5 MB per candidate). Cloudflare's default rules cache
// .bin and .js files but not .wasm/.task/.tflite, so every candidate used to fetch them from this server (1,000
// starting together = 18.5 GB through the tunnel). They are also served as /dl/<version>/<name>.bin with a one-year
// immutable cache, so Cloudflare's edge and the browser keep them; any change to a file gives a new version URL.
const DETECTOR = {
  'vision_wasm_internal.wasm': [path.join(NM, '@mediapipe', 'tasks-vision', 'wasm', 'vision_wasm_internal.wasm'), 'application/wasm'],
  'vision_wasm_internal.js': [path.join(NM, '@mediapipe', 'tasks-vision', 'wasm', 'vision_wasm_internal.js'), 'text/javascript; charset=utf-8'],
  'face_landmarker.task': [path.join(PUBLIC, 'models', 'face_landmarker.task'), 'application/octet-stream'],
  'efficientdet_lite0.tflite': [path.join(PUBLIC, 'models', 'efficientdet_lite0.tflite'), 'application/octet-stream'],
  'blaze_face_short_range.tflite': [path.join(PUBLIC, 'models', 'blaze_face_short_range.tflite'), 'application/octet-stream'],
};
const DETECTOR_VER = (() => {
  const h = crypto.createHash('sha256');
  for (const [file] of Object.values(DETECTOR)) if (fs.existsSync(file)) h.update(fs.readFileSync(file));
  return h.digest('hex').slice(0, 10);
})();
app.get('/dl/:ver/:name', (req, res, next) => {
  const m = /^(.+)\.bin$/.exec(req.params.name);
  const d = m && DETECTOR[m[1]];
  if (!d || req.params.ver !== DETECTOR_VER || !fs.existsSync(d[0])) return next();
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('Content-Type', d[1]);
  res.sendFile(d[0]);
});

const stampedPages = new Map();
for (const page of ['index.html', 'exam.html', 'result.html', 'crm.html', 'admin/index.html', 'admin/login.html', 'admin/offline.html']) {
  const html = fs.readFileSync(path.join(PUBLIC, page), 'utf8').replace(/(src|href)="(\/[^"?#]+\.(?:js|css))"/g, (m, attr, url) => {
    const file = assetFile(url);
    if (!fs.existsSync(file)) return m;
    const v = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    return `${attr}="${url}?v=${v}"`;
  }).replace('data-dl=""', `data-dl="${DETECTOR_VER}"`);
  stampedPages.set(page, html);
}
const pageFor = (p) => {
  const rel = p.replace(/^\/+/, '');
  if (rel === '') return 'index.html';
  if (stampedPages.has(rel)) return rel;
  if (stampedPages.has(`${rel}.html`)) return `${rel}.html`;
  if (stampedPages.has(`${rel.replace(/\/$/, '')}/index.html`)) return `${rel.replace(/\/$/, '')}/index.html`;
  return null;
};
// Personal exam link sent by the CRM: /e/<token> opens the CRM login page (the page reads the token from the path).
app.get('/e/:token', (req, res, next) => {
  if (!/^[\w-]{16,64}$/.test(req.params.token)) return next();
  res.set('Cache-Control', 'no-store').type('html').send(stampedPages.get('crm.html'));
});
app.get(/.*/, (req, res, next) => {
  const page = pageFor(req.path);
  if (!page) return next();
  if (page === 'admin/index.html' && !req.path.endsWith('/') && !req.path.endsWith('.html')) return res.redirect(301, '/admin/');
  res.set('Cache-Control', 'no-cache').type('html').send(stampedPages.get(page));
});

for (const [prefix, dir] of Object.entries(VENDOR)) app.use(prefix.slice(0, -1), express.static(dir, { maxAge: '7d' }));
app.use(express.static(PUBLIC, { extensions: ['html'], index: 'index.html' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

const PORT = Number(process.env.PORT) || 3000;
// Behind Cloudflare Tunnel or a reverse proxy, set HOST=127.0.0.1 so the app is reachable only through it.
const HOST = process.env.HOST || '0.0.0.0';
// A long accept queue so a burst of new connections (thousands of candidates at the start or end of an exam) waits
// instead of being dropped; a dropped connection is retried by the client's TCP only after 1, 3, 7, 15 s.
const server = app.listen({ port: PORT, host: HOST, backlog: 4096 }, () => {
  console.log(`KL Entrance Exam portal running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Admin portal: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/admin/`);
});
// Keep idle connections from the proxy (Traefik/Cloudflare reuse them for up to 90 s) open longer than Node's 5 s
// default, so traffic flows over existing connections rather than constantly opening new ones.
server.keepAliveTimeout = 95000;
server.headersTimeout = 100000;

// Clean stop for systemd / PM2 restarts: finish in-flight requests, then close the database.
function shutdown(signal) {
  console.log(`${signal} received, shutting down…`);
  server.close(() => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
