// Gallery backup server: email + password accounts, per-user media backup.
// Run: npm install && npm start   (then open http://localhost:3000)
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const QUOTA = (Number(process.env.QUOTA_MB) || 5120) * 1024 * 1024; // per user
const MAX_FILE = (Number(process.env.MAX_FILE_MB) || 1024) * 1024 * 1024;
const FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });

// ---------- tiny JSON "database" (atomic writes) ----------
const DB_PATH = path.join(DATA, 'db.json');
let db = { users: {}, items: {} };
try { db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); } catch {}
function save() {
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_PATH);
}

// ---------- auth helpers ----------
const SECRET_PATH = path.join(DATA, 'secret.key');
let SECRET = process.env.SECRET;
if (!SECRET) {
  try { SECRET = fs.readFileSync(SECRET_PATH, 'utf8'); }
  catch { SECRET = crypto.randomBytes(48).toString('hex'); fs.writeFileSync(SECRET_PATH, SECRET, { mode: 0o600 }); }
}
const b64 = (b) => Buffer.from(b).toString('base64url');
function sign(uid) {
  const body = b64(JSON.stringify({ uid, exp: Date.now() + 30 * 864e5 }));
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p.uid : null;
  } catch { return null; }
}
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');

const fails = new Map(); // simple brute-force limiter
function tooMany(key) {
  const f = fails.get(key);
  return f && f.n >= 10 && Date.now() - f.t < 15 * 60e3;
}
function fail(key) {
  const f = fails.get(key);
  fails.set(key, { n: f && Date.now() - f.t < 15 * 60e3 ? f.n + 1 : 1, t: Date.now() });
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : req.query.t;
  const uid = verify(token);
  if (!uid || !db.users[uid]) return res.status(401).json({ error: 'Please log in again' });
  req.uid = uid;
  next();
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { // CORS so the UI can be hosted elsewhere if wanted
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,PATCH,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '100kb' }));

const emailOk = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

app.post('/api/register', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  if (!emailOk(email)) return res.status(400).json({ error: 'Enter a valid email' });
  if (pw.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (Object.values(db.users).some((u) => u.email === email))
    return res.status(409).json({ error: 'An account with this email already exists' });
  const id = crypto.randomUUID();
  const salt = crypto.randomBytes(16).toString('hex');
  db.users[id] = { id, email, salt, hash: hash(pw, salt), created: Date.now() };
  db.items[id] = [];
  save();
  res.json({ token: sign(id), email });
});

app.post('/api/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  const key = email + '|' + req.ip;
  if (tooMany(key)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const u = Object.values(db.users).find((x) => x.email === email);
  const ok = u && crypto.timingSafeEqual(Buffer.from(hash(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
  if (!ok) { fail(key); return res.status(401).json({ error: 'Wrong email or password' }); }
  fails.delete(key);
  res.json({ token: sign(u.id), email: u.email });
});

const usage = (uid) => {
  const list = db.items[uid] || [];
  return { count: list.length, bytes: list.reduce((s, i) => s + i.size, 0), quota: QUOTA };
};
app.get('/api/me', auth, (req, res) => res.json({ email: db.users[req.uid].email, ...usage(req.uid) }));

app.get('/api/backup', auth, (req, res) => {
  res.json((db.items[req.uid] || []).map(({ file, ...pub }) => pub));
});

const upload = multer({
  limits: { fileSize: MAX_FILE },
  storage: multer.diskStorage({
    destination: (req, f, cb) => {
      const d = path.join(FILES, req.uid);
      fs.mkdirSync(d, { recursive: true });
      cb(null, d);
    },
    filename: (req, f, cb) => cb(null, crypto.randomUUID()),
  }),
});

app.post('/api/backup', auth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  const list = (db.items[req.uid] ||= []);
  const b = req.body;
  const clientId = String(b.clientId || '');
  const dup = clientId && list.find((i) => i.clientId === clientId);
  if (dup) { fs.unlink(req.file.path, () => {}); return res.json({ id: dup.id, existed: true }); }
  if (usage(req.uid).bytes + req.file.size > QUOTA) {
    fs.unlink(req.file.path, () => {});
    return res.status(413).json({ error: 'Backup storage is full' });
  }
  const item = {
    id: crypto.randomUUID(),
    clientId,
    file: path.basename(req.file.path),
    name: String(b.name || 'file').slice(0, 255),
    mime: String(b.mime || 'application/octet-stream').slice(0, 100),
    kind: b.kind === 'video' ? 'video' : 'image',
    size: req.file.size,
    takenAt: Number(b.takenAt) || Date.now(),
    fav: b.fav === 'true',
    uploaded: Date.now(),
  };
  list.push(item);
  save();
  res.json({ id: item.id });
});

app.get('/api/backup/:id/file', auth, (req, res) => {
  const item = (db.items[req.uid] || []).find((i) => i.id === req.params.id);
  if (!item) return res.sendStatus(404);
  res.type(item.mime);
  res.sendFile(path.join(FILES, req.uid, item.file)); // supports Range for video
});

app.patch('/api/backup/:id', auth, (req, res) => {
  const item = (db.items[req.uid] || []).find((i) => i.id === req.params.id);
  if (!item) return res.sendStatus(404);
  if (typeof req.body.fav === 'boolean') item.fav = req.body.fav;
  save();
  res.json({ ok: true });
});

app.delete('/api/backup/:id', auth, (req, res) => {
  const list = db.items[req.uid] || [];
  const i = list.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.sendStatus(404);
  const [item] = list.splice(i, 1);
  save();
  fs.unlink(path.join(FILES, req.uid, item.file), () => {});
  res.json({ ok: true });
});

// Serve frontend files safely from the repository root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const publicFiles = new Set([
  'style.css',
  'app.js',
  'manifest.json',
  'sw.js',
  'icon-192.png',
  'icon-512.png',
  'icon.svg'
]);

app.get('/:file', (req, res, next) => {
  if (!publicFiles.has(req.params.file)) return next();
  res.sendFile(path.join(__dirname, req.params.file));
});
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, () => console.log(`Gallery running on http://localhost:${PORT}`));
