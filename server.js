const express = require('express');
const multer = require('multer');
const path = require('path');

const { GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH = 'main', ACCESS_CODE = '', PARTY_NAME = 'Recuerdos de la fiesta',
  RETOS: RETOS_ENV = '', MAX_FOTOS: MAX_FOTOS_ENV = '10', MAX_RETOS: MAX_RETOS_ENV = '15', MAX_TOTAL: MAX_TOTAL_ENV = '900',
  GITHUB_API_URL = 'https://api.github.com', PORT = 3000 } = process.env;
if (!GITHUB_TOKEN || !GITHUB_REPO) { console.error('Faltan las variables GITHUB_TOKEN y GITHUB_REPO'); process.exit(1); }

const intEnv = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };

const RETOS = (RETOS_ENV ? RETOS_ENV.split('|') : [
  '🎂 Selfie con la festejada', '🥂 Foto del brindis', '💃 Todos bailando', '📸 La mejor pose del grupo',
  '🌟 La foto más divertida de la noche'
]).map(s => s.trim()).filter(Boolean).slice(0, 20);

const MAX_FOTOS = Math.max(1, intEnv(MAX_FOTOS_ENV, 10));   // fotos normales por invitado
const MAX_RETOS = Math.max(0, intEnv(MAX_RETOS_ENV, 15));   // fotos de retos por invitado (antes no tenían tope)
const MAX_TOTAL = Math.max(10, intEnv(MAX_TOTAL_ENV, 900)); // tope global: GitHub solo lista 1000 archivos por carpeta
const MAX_FILE_MB = 10;                                     // el navegador ya reduce las fotos a ~1 MB
const BASE = `${GITHUB_API_URL}/repos/${GITHUB_REPO}/contents`;
const API = `${BASE}/fotos`;
const H = { Authorization: `Bearer ${GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'fiesta-fotos' };
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
const NAME_RE = /^\d+_[a-z0-9]+_[A-Za-z0-9-]+(_r\d+)?\.(jpg|png|webp|gif|mp4|mov|webm)$/;

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { // cabeceras de seguridad básicas, sin dependencias
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', // evita que ?c=CLAVE se filtre en el Referer
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  });
  next();
});
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_MB * 1024 * 1024 } });
app.use(express.static(path.join(__dirname, 'public')));

const needCode = (req, res, next) => ACCESS_CODE && req.get('x-code') !== ACCESS_CODE ? res.status(401).json({ error: 'codigo' }) : next();

// GitHub no admite varias escrituras a la vez en la misma rama: las ponemos en fila.
let chain = Promise.resolve();
const enqueue = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

async function putFile(name, buf, tries = 2) {
  const r = await fetch(`${API}/${name}`, {
    method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: `foto ${name}`, content: buf.toString('base64'), branch: GITHUB_BRANCH })
  });
  if (r.ok) return;
  if (r.status === 409 && tries > 1) return putFile(name, buf, tries - 1);
  throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// ---- Datos pequeños (me gusta, mensajes y cuotas) guardados como JSON en la carpeta data/ del repositorio
const stores = {
  likes: { file: 'likes.json', def: {} },
  msgs: { file: 'mensajes.json', def: [] },
  cuotas: { file: 'cuotas.json', def: {} } // { "<voter>": { n: fotos normales, r: fotos de retos, t: [números de reto completados] } }
};
Object.values(stores).forEach(s => { s.data = null; s.sha = null; s.timer = null; s.loading = null; });
const cleanRetos = t => Array.isArray(t) ? [...new Set(t.filter(x => Number.isInteger(x) && x >= 0 && x < 100))].sort((a, b) => a - b) : [];

async function ensure(s) {
  if (s.data !== null) return;
  if (!s.loading) {
    s.loading = (async () => {
      const r = await fetch(`${BASE}/data/${s.file}?ref=${GITHUB_BRANCH}`, { headers: H });
      if (r.status === 404) { s.data = JSON.parse(JSON.stringify(s.def)); return; }
      if (!r.ok) throw new Error('GitHub ' + r.status); // no sobrescribimos datos si no pudimos leerlos
      const j = await r.json();
      if (!j.content) throw new Error(`${s.file} pesa más de 1 MB o está vacío en la API de GitHub`);
      let data = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
      if (!data || typeof data !== 'object') data = JSON.parse(JSON.stringify(s.def));
      if (s === stores.msgs) {
        if (!Array.isArray(data)) data = [];
      } else {
        if (Array.isArray(data)) data = {};
        for (const k of Object.keys(data)) {
          if (s === stores.likes) {
            if (Array.isArray(data[k])) data[k] = { heart: data[k] }; // formato anterior: solo me gusta
            else if (!data[k] || typeof data[k] !== 'object') delete data[k];
          } else { // cuotas
            if (typeof data[k] === 'number') data[k] = { n: data[k], r: 0, t: [] }; // formato anterior: un número suelto
            else if (!data[k] || typeof data[k] !== 'object') delete data[k];
            else data[k] = { n: +data[k].n || 0, r: +data[k].r || 0, t: cleanRetos(data[k].t) };
          }
        }
      }
      s.sha = j.sha; s.data = data;
    })().finally(() => { s.loading = null; });
  }
  await s.loading; // si dos peticiones coinciden en el arranque, comparten la misma carga
}

async function saveNow(s, tries = 2) {
  const body = { message: `datos ${s.file}`, content: Buffer.from(JSON.stringify(s.data)).toString('base64'), branch: GITHUB_BRANCH };
  if (s.sha) body.sha = s.sha;
  const r = await fetch(`${BASE}/data/${s.file}`, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (r.ok) { s.sha = (await r.json()).content.sha; return; }
  if ((r.status === 409 || r.status === 422) && tries > 1) {
    const g = await fetch(`${BASE}/data/${s.file}?ref=${GITHUB_BRANCH}`, { headers: H });
    if (g.ok) s.sha = (await g.json()).sha;
    return saveNow(s, tries - 1);
  }
  throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// Los cambios se guardan 3 s después del último (para no crear un commit por reacción).
// Si GitHub falla, se reintenta a los 15 s en vez de dejar el cambio solo en memoria.
const touch = (s, delay = 3000) => {
  if (s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = null;
    enqueue(() => saveNow(s)).catch(e => { console.error('No se pudo guardar ' + s.file + ': ' + e.message); touch(s, 15000); });
  }, delay);
};

const shutdown = async () => { // al reiniciar, guardamos lo pendiente
  for (const s of Object.values(stores)) if (s.timer) { clearTimeout(s.timer); s.timer = null; try { await saveNow(s); } catch (e) { console.error(e.message); } }
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

let listCache = null;
async function getNames() {
  if (!listCache || Date.now() - listCache.at > 8000) {
    const r = await fetch(`${API}?ref=${GITHUB_BRANCH}`, { headers: H });
    const items = r.status === 404 ? [] : r.ok ? await r.json() : null;
    if (!items) throw new Error('GitHub ' + r.status);
    listCache = { at: Date.now(), names: items.map(i => i.name).filter(n => NAME_RE.test(n)).sort().reverse() };
  }
  return listCache.names;
}

app.get('/api/config', (req, res) => res.json({ name: PARTY_NAME, needsCode: !!ACCESS_CODE, retos: RETOS, maxFotos: MAX_FOTOS, maxRetos: MAX_RETOS }));

const quotaOf = (q, voter) => { const u = q.data[voter]; return u && typeof u === 'object' ? { n: u.n || 0, r: u.r || 0, t: Array.isArray(u.t) ? u.t : [] } : { n: 0, r: 0, t: [] }; };
app.get('/api/quota', async (req, res) => {
  const v = String(req.query.v || '');
  if (!/^[A-Za-z0-9-]{8,40}$/.test(v)) return res.sendStatus(400);
  try { await ensure(stores.cuotas); const u = quotaOf(stores.cuotas, v); res.json({ used: u.n, limit: MAX_FOTOS, retosUsed: u.r, retosLimit: MAX_RETOS, retosDone: u.t }); }
  catch (e) { console.error(e.message); res.status(502).json({ error: 'github' }); }
});

app.post('/api/upload', needCode, (req, res) => {
  upload.single('file')(req, res, async err => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code || 'error' });
    const f = req.file, ext = f && EXT[f.mimetype];
    if (!ext || f.mimetype.startsWith('video/')) return res.status(415).json({ error: 'tipo' }); // ya no se suben vídeos
    const by = String(req.body.by || 'Invitado').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'Invitado';
    const rt = /^\d{1,2}$/.test(req.body.reto || '') ? +req.body.reto : -1;
    const tag = rt >= 0 && rt < RETOS.length ? `_r${rt}` : '';
    const voter = /^[A-Za-z0-9-]{8,40}$/.test(req.body.voter || '') ? req.body.voter : '';
    if (!voter) return res.status(400).json({ error: 'voter' }); // se pide también en retos, para aplicar su tope y saber cuáles completó
    const name = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${by}${tag}.${ext}`;
    try {
      await enqueue(async () => {
        if ((await getNames()).length >= MAX_TOTAL) throw Object.assign(new Error('lleno'), { lleno: true });
        const q = stores.cuotas; await ensure(q);
        const u = q.data[voter] || (q.data[voter] = { n: 0, r: 0, t: [] });
        if (!Array.isArray(u.t)) u.t = []; // por si el objeto venía de una versión anterior
        if (tag) { // las fotos de retos van aparte del límite normal; cada reto se completa una sola vez
          if (u.t.includes(rt)) throw Object.assign(new Error('reto_hecho'), { hecho: true });
          if ((u.r || 0) >= MAX_RETOS) throw Object.assign(new Error('limite_retos'), { retos: true });
          await putFile(name, f.buffer);
          u.r = (u.r || 0) + 1; u.t.push(rt); u.t.sort((a, b) => a - b);
        } else {
          if ((u.n || 0) >= MAX_FOTOS) throw Object.assign(new Error('limite'), { limite: true });
          await putFile(name, f.buffer);
          u.n = (u.n || 0) + 1;
        }
        listCache = null; touch(q);
      });
      res.json({ ok: true, name });
    } catch (e) {
      if (e.limite) return res.status(403).json({ error: 'limite' });
      if (e.hecho) return res.status(403).json({ error: 'reto_hecho' });
      if (e.retos) return res.status(403).json({ error: 'limite_retos' });
      if (e.lleno) return res.status(403).json({ error: 'lleno' });
      console.error(e.message); res.status(502).json({ error: 'github' });
    }
  });
});

app.get('/api/list', async (req, res) => {
  try { res.json(await getNames()); } catch (e) { console.error(e.message); res.status(502).json({ error: 'github' }); }
});

// ---- Reacciones (❤️ 😂 🔥 👏)
const REACTS = ['heart', 'laugh', 'fire', 'clap'];
app.get('/api/reactions', async (req, res) => {
  try {
    await ensure(stores.likes);
    const v = String(req.query.v || ''), counts = {}, mine = {};
    for (const [n, o] of Object.entries(stores.likes.data)) {
      counts[n] = {};
      for (const k of REACTS) { const a = o[k] || []; if (a.length) counts[n][k] = a.length; if (a.includes(v)) (mine[n] || (mine[n] = [])).push(k); }
    }
    res.json({ counts, mine });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'github' }); }
});
app.post('/api/react', needCode, express.json({ limit: '2kb' }), async (req, res) => {
  const { name, voter, kind } = req.body || {};
  if (!NAME_RE.test(name) || !REACTS.includes(kind) || !/^[A-Za-z0-9-]{8,40}$/.test(voter || '')) return res.sendStatus(400);
  try {
    const s = stores.likes; await ensure(s);
    if (!(await getNames()).includes(name)) return res.sendStatus(404);
    const o = s.data[name] || (s.data[name] = {}), arr = o[kind] || (o[kind] = []), i = arr.indexOf(voter);
    if (i >= 0) arr.splice(i, 1); else arr.push(voter);
    const count = arr.length;
    if (!count) delete o[kind];
    if (!Object.keys(o).length) delete s.data[name];
    touch(s); res.json({ on: i < 0, count });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'github' }); }
});

// ---- Libro de visitas
const cutBytes = (str, max) => { // recorta sin partir caracteres (emojis incluidos): 600 bytes ≈ 600 letras o 150 emojis
  let out = '', bytes = 0;
  for (const ch of str) { const b = Buffer.byteLength(ch); if (bytes + b > max) break; out += ch; bytes += b; }
  return out;
};
app.get('/api/guestbook', async (req, res) => {
  try { await ensure(stores.msgs); res.json(stores.msgs.data.slice().reverse()); }
  catch (e) { console.error(e.message); res.status(502).json({ error: 'github' }); }
});
app.post('/api/guestbook', needCode, express.json({ limit: '4kb' }), async (req, res) => {
  const text = cutBytes(String((req.body || {}).text || '').trim(), 600); // así 500 mensajes quedan muy por debajo de 1 MB
  const by = String((req.body || {}).by || 'Invitado').trim().slice(0, 30) || 'Invitado';
  if (!text) return res.sendStatus(400);
  try {
    const s = stores.msgs; await ensure(s);
    if (s.data.length >= 500) return res.status(429).json({ error: 'lleno' });
    s.data.push({ by, text, at: Date.now() }); touch(s); res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'github' }); }
});

// ---- Archivos (con caché en memoria para no gastar el límite de la API)
const cache = new Map(); let cacheBytes = 0;
async function getFile(name) {
  if (cache.has(name)) { const v = cache.get(name); cache.delete(name); cache.set(name, v); return v; }
  const r = await fetch(`${API}/${name}?ref=${GITHUB_BRANCH}`, { headers: { ...H, Accept: 'application/vnd.github.raw+json' } });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  cache.set(name, buf); cacheBytes += buf.length;
  while (cacheBytes > 120e6) { const k = cache.keys().next().value; cacheBytes -= cache.get(k).length; cache.delete(k); }
  return buf;
}
app.get('/media/:name', async (req, res) => {
  const name = req.params.name;
  if (!NAME_RE.test(name)) return res.sendStatus(400);
  try {
    const buf = await getFile(name);
    if (!buf) return res.sendStatus(404);
    res.set({ 'Content-Type': MIME[name.split('.').pop()], 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' });
    if (req.query.dl) { res.set('Content-Disposition', `attachment; filename="${name}"`); res.set('Content-Length', buf.length); return res.end(buf); }
    const m = /^bytes=(\d*)-(\d*)$/.exec((req.get('range') || '').trim());
    if (m && (m[1] || m[2])) { // los iPhone piden los vídeos por partes
      const len = buf.length;
      const start = m[1] ? +m[1] : Math.max(0, len - +m[2]);
      const end = m[1] && m[2] ? Math.min(+m[2], len - 1) : len - 1;
      if (start > end || start >= len) { // rango imposible: 416 en vez de una longitud negativa
        res.status(416).set('Content-Range', `bytes */${len}`);
        return res.end();
      }
      res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${len}`, 'Content-Length': end - start + 1 });
      return res.end(buf.subarray(start, end + 1));
    }
    res.set('Content-Length', buf.length); res.end(buf);
  } catch (e) { console.error(e.message); res.sendStatus(502); }
});

app.listen(PORT, () => console.log('Listo en el puerto ' + PORT));
