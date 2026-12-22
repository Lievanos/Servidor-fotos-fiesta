'use strict';
// Álbum de fotos para eventos (varios eventos en un solo servidor).
// Los invitados suben fotos desde el celular; todo se guarda en un repositorio de GitHub.
const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const env = process.env;
const GITHUB_TOKEN = env.GITHUB_TOKEN, GITHUB_REPO = env.GITHUB_REPO, BRANCH = env.GITHUB_BRANCH || 'main';
if (!GITHUB_TOKEN || !GITHUB_REPO) { console.error('Faltan las variables GITHUB_TOKEN y GITHUB_REPO'); process.exit(1); }
const ADMIN_CODE = env.ADMIN_CODE || '';                                  // clave del panel /admin (si está vacía, el panel se apaga)
const DEFAULT_EVENT = (env.DEFAULT_EVENT || 'nancy').toLowerCase();       // evento que abre la dirección raíz "/"
const LEGACY_EVENT = (env.LEGACY_EVENT === undefined ? DEFAULT_EVENT : env.LEGACY_EVENT).toLowerCase(); // evento cuyos datos están en la raíz del repo (fotos/ y data/); "ninguno" para apagarlo
const API_URL = env.GITHUB_API_URL || 'https://api.github.com';
const PUBLIC_URL = (env.PUBLIC_URL || '').replace(/\/+$/, '');
const PORT = env.PORT || 3000;
const num = (v, d, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const DEF = { maxFotos: num(env.MAX_FOTOS, 10, 1, 100), maxRetos: num(env.MAX_RETOS, 15, 0, 50), maxTotal: num(env.MAX_TOTAL, 900, 10, 950) };
const MAX_UPLOAD = 10 * 1024 * 1024;

// ---------- Temas de color
const PRESETS = {
  xv:     { nombre: 'XV años / charro (pergamino y vino)', bg1: '#f3e6c4', bg2: '#e8d4a2', glow: '#fff7de', card: 'rgba(255,250,236,.95)', ink: '#3f2616', mut: '#7d5f45', gold: '#b8893a', goldd: '#8a6212', edge: '#c9a24a', p1: '#6e1a36', p2: '#a8325a', acc: '#7a1f3d', soft: '#d98ba0', leaf: '#5f7f4f', t2a: '#8b5a32', t2b: '#5b3a22', field: '#fffdf5', fieldInk: '#3f2616', dark: '#1e120a', inset: '#efe0bb', chip: 'rgba(63,38,22,.8)', shut: '#f3d98b', light: '#f6ebcc' },
  boda:   { nombre: 'Boda (marfil, oro y verde salvia)', bg1: '#faf6ee', bg2: '#efe5d3', glow: '#ffffff', card: 'rgba(255,255,255,.95)', ink: '#3a3a34', mut: '#7a7468', gold: '#b79a5b', goldd: '#8a6d2f', edge: '#cdb67e', p1: '#4f6246', p2: '#7d9470', acc: '#4f6246', soft: '#a9bfa0', leaf: '#7d9470', t2a: '#b79a5b', t2b: '#8a6d2f', field: '#ffffff', fieldInk: '#3a3a34', dark: '#17140e', inset: '#f1e8d6', chip: 'rgba(58,58,52,.8)', shut: '#fffdf5', light: '#fffdf5' },
  cumple: { nombre: 'Cumpleaños (rosa y morado)', bg1: '#fff0f6', bg2: '#ffd9ea', glow: '#ffffff', card: 'rgba(255,255,255,.95)', ink: '#3b2145', mut: '#7a5a86', gold: '#f59e0b', goldd: '#b45309', edge: '#f4a9cb', p1: '#9d174d', p2: '#ec4899', acc: '#9d174d', soft: '#f9a8d4', leaf: '#10b981', t2a: '#7c3aed', t2b: '#4c1d95', field: '#ffffff', fieldInk: '#3b2145', dark: '#1a1028', inset: '#ffe4f0', chip: 'rgba(59,33,69,.8)', shut: '#ffffff', light: '#fff5fa' },
  noche:  { nombre: 'Noche (oscuro con morado)', bg1: '#1b1430', bg2: '#2d2250', glow: '#4b3a85', card: 'rgba(44,33,78,.92)', ink: '#f6eef7', mut: '#c0b2dc', gold: '#e8c26a', goldd: '#f1d68a', edge: '#8a74c9', p1: '#6d28d9', p2: '#c026d3', acc: '#f0abfc', soft: '#a78bfa', leaf: '#34d399', t2a: '#0ea5e9', t2b: '#1d4ed8', field: 'rgba(255,255,255,.1)', fieldInk: '#f6eef7', dark: '#0d0a1a', inset: '#2d2250', chip: 'rgba(13,10,26,.8)', shut: '#ffffff', light: '#f6eef7' }
};
const COLOR_KEYS = ['bg1', 'bg2', 'glow', 'ink', 'mut', 'gold', 'goldd', 'edge', 'p1', 'p2', 'acc', 'soft', 'leaf', 't2a', 't2b', 'dark', 'inset', 'shut', 'light'];

const RETOS_BASE = ['🎂 Selfie con el festejado', '🥂 Foto del brindis', '💃 Todos bailando', '📸 La mejor pose del grupo', '🌟 La foto más divertida de la noche'];

// ---------- GitHub
const BASE = `${API_URL}/repos/${GITHUB_REPO}/contents`;
const H = { Authorization: `Bearer ${GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'album-eventos' };
const gh = (p, o = {}) => fetch(`${BASE}/${p}`, { ...o, headers: { ...H, ...(o.headers || {}) } });
let chain = Promise.resolve(); // GitHub no admite escrituras en paralelo en la misma rama: van en fila
const enqueue = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
const NAME_RE = /^\d+_[a-z0-9]+_[A-Za-z0-9-]+(_r\d+)?\.(jpg|png|webp|gif|mp4|mov|webm)$/;
const VOTER_RE = /^[A-Za-z0-9-]{8,40}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const RESERVED = new Set(['admin', 'api', 'media', 'static', 'public', 'proyector']);

// En el evento "legacy" los archivos están en la raíz del repositorio (como en la versión anterior); los demás en eventos/<slug>/
const dirOf = s => (s === LEGACY_EVENT ? '' : `eventos/${s}/`);
const photosPath = s => `${dirOf(s)}fotos`;
const dataPath = (s, f) => `${dirOf(s)}data/${f}`;

// ---------- Archivos JSON pequeños guardados en el repo (con guardado diferido y reintento)
const stores = new Map();
function store(p, def, migrate) {
  let s = stores.get(p);
  if (!s) { s = { path: p, def, migrate, data: null, sha: null, timer: null, loading: null }; stores.set(p, s); }
  return s;
}
function ensure(s) {
  if (s.data !== null) return Promise.resolve();
  if (!s.loading) {
    s.loading = (async () => {
      const r = await gh(`${s.path}?ref=${BRANCH}`);
      if (r.status === 404) s.data = JSON.parse(JSON.stringify(s.def));
      else if (!r.ok) throw new Error('GitHub ' + r.status); // si no pudimos leer, no sobrescribimos nada
      else { const j = await r.json(); s.sha = j.sha; s.data = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')); }
      if (s.migrate) s.migrate(s.data);
    })().finally(() => { s.loading = null; });
  }
  return s.loading;
}
async function saveNow(s, tries = 2) {
  const body = { message: `datos ${s.path}`, content: Buffer.from(JSON.stringify(s.data)).toString('base64'), branch: BRANCH };
  if (s.sha) body.sha = s.sha;
  const r = await gh(s.path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (r.ok) { s.sha = (await r.json()).content.sha; return; }
  if ((r.status === 409 || r.status === 422) && tries > 1) {
    const g = await gh(`${s.path}?ref=${BRANCH}`);
    if (g.ok) s.sha = (await g.json()).sha;
    return saveNow(s, tries - 1);
  }
  throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
function schedule(s, ms) {
  if (s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = null;
    enqueue(() => saveNow(s)).catch(e => { console.error(e.message); schedule(s, 15000); });
  }, ms);
}
const touch = s => schedule(s, 3000);
async function flushAll() {
  for (const s of stores.values()) if (s.timer) { clearTimeout(s.timer); s.timer = null; try { await saveNow(s); } catch (e) { console.error(e.message); } }
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { await flushAll(); process.exit(0); });

const migrateLikes = d => { for (const n of Object.keys(d)) if (Array.isArray(d[n])) d[n] = { heart: d[n] }; };
const migrateCuotas = d => { for (const v of Object.keys(d)) { const c = d[v]; if (typeof c === 'number') d[v] = { n: c, r: 0, t: [] }; else if (c && !Array.isArray(c.t)) c.t = []; } };
const evStore = store('eventos.json', {});
const likesS = s => store(dataPath(s, 'likes.json'), {}, migrateLikes);
const msgsS = s => store(dataPath(s, 'mensajes.json'), []);
const cuotasS = s => store(dataPath(s, 'cuotas.json'), {}, migrateCuotas);

// ---------- Eventos
const str = (v, n, d = '') => (typeof v === 'string' ? v.trim().slice(0, n) : d);
function seedLegacy() { // el evento original (XV años de Nancy Ruiz), por si todavía no se guardó en eventos.json
  return { active: true, kicker: 'Mis XV Años', title: 'Nancy Ruiz', date: '20 de diciembre de 2026', tagline: 'Comparte tus fotos y deja un mensaje para esta noche inolvidable',
    footer: '🐎 Con cariño, para Nancy 🌹', emoji: '🌹🌸🌼🌸🌹', messageTo: 'Nancy', theme: 'xv', colors: {},
    retos: env.RETOS ? env.RETOS.split('|') : RETOS_BASE, code: env.ACCESS_CODE || '' };
}
function full(ev, slug) { // completa con valores por defecto
  const retos = (Array.isArray(ev.retos) ? ev.retos : []).map(r => str(r, 80)).filter(Boolean).slice(0, 20);
  const theme = PRESETS[ev.theme] ? ev.theme : 'xv';
  const colors = {}; for (const k of COLOR_KEYS) if (/^#[0-9a-fA-F]{6}$/.test((ev.colors || {})[k] || '')) colors[k] = ev.colors[k];
  return { slug, active: ev.active !== false, kicker: str(ev.kicker, 40), title: str(ev.title, 60), date: str(ev.date, 60), tagline: str(ev.tagline, 120), footer: str(ev.footer, 100),
    emoji: str(ev.emoji, 30), messageTo: str(ev.messageTo, 40) || str(ev.title, 60), theme, colors, retos, code: str(ev.code, 40),
    maxFotos: num(ev.maxFotos, DEF.maxFotos, 1, 100), maxRetos: num(ev.maxRetos, DEF.maxRetos, 0, 50), maxTotal: num(ev.maxTotal, DEF.maxTotal, 10, 950),
    created: ev.created || null, updated: ev.updated || null };
}
const palette = ev => ({ ...PRESETS[ev.theme], ...ev.colors });
async function getEvent(slug) {
  if (slug === '_') slug = DEFAULT_EVENT;
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) return null;
  await ensure(evStore);
  const raw = own(evStore.data, slug) || (slug === LEGACY_EVENT ? seedLegacy() : null);
  if (!raw) return null;
  const ev = full(raw, slug);
  return ev.active ? ev : null;
}
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const origin = req => PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
const guestUrl = (req, ev) => `${origin(req)}/e/${ev.slug}${ev.code ? '?c=' + encodeURIComponent(ev.code) : ''}`;
const projUrl = (req, ev) => `${origin(req)}/e/${ev.slug}/proyector${ev.code ? '?c=' + encodeURIComponent(ev.code) : ''}`;
const qrSvg = url => QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });

// ---------- Fotos
const listCache = new Map();
async function getNames(slug) {
  const c = listCache.get(slug);
  if (c && Date.now() - c.at < 8000) return c.names;
  const r = await gh(`${photosPath(slug)}?ref=${BRANCH}`);
  const items = r.status === 404 ? [] : r.ok ? await r.json() : null;
  if (!Array.isArray(items)) throw new Error('GitHub ' + r.status);
  const names = items.map(i => i.name).filter(n => NAME_RE.test(n)).sort().reverse();
  listCache.set(slug, { at: Date.now(), names });
  return names;
}
async function putFile(slug, name, buf, tries = 2) {
  const r = await gh(`${photosPath(slug)}/${name}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: `foto ${name}`, content: buf.toString('base64'), branch: BRANCH }) });
  if (r.ok) return;
  if (r.status === 409 && tries > 1) return putFile(slug, name, buf, tries - 1);
  throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
const cache = new Map(); let cacheBytes = 0; // caché en memoria de las fotos más vistas
async function getFile(slug, name) {
  const key = `${slug}/${name}`;
  if (cache.has(key)) { const v = cache.get(key); cache.delete(key); cache.set(key, v); return v; }
  const r = await gh(`${photosPath(slug)}/${name}?ref=${BRANCH}`, { headers: { Accept: 'application/vnd.github.raw+json' } });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  cache.set(key, buf); cacheBytes += buf.length;
  while (cacheBytes > 120e6) { const k = cache.keys().next().value; cacheBytes -= cache.get(k).length; cache.delete(k); }
  return buf;
}

// ---------- App
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
app.use((req, res, next) => {
  res.set({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
  next();
});
const pub = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/e/:slug', pub('index.html'));
app.get('/e/:slug/proyector', pub('proyector.html'));
app.get('/admin', pub('admin.html'));
app.use(express.static(path.join(__dirname, 'public')));

const fail = (res, e) => { console.error(e && e.message); res.status(502).json({ error: 'github' }); };

// ----- Panel de administración
const admin = express.Router();
admin.use((req, res, next) => {
  if (!ADMIN_CODE) return res.status(503).json({ error: 'admin_off' });
  if (!same(req.get('x-admin') || '', ADMIN_CODE)) return res.status(401).json({ error: 'admin' });
  next();
});
admin.get('/events', async (req, res) => {
  try {
    await ensure(evStore);
    const slugs = new Set(Object.keys(evStore.data)); if (LEGACY_EVENT !== 'ninguno') slugs.add(LEGACY_EVENT);
    const events = await Promise.all([...slugs].map(async s => {
      const ev = full(own(evStore.data, s) || seedLegacy(), s);
      let photos = null; try { photos = (await getNames(s)).length; } catch (e) { /* sin dato */ }
      return { ...ev, photos, legacy: s === LEGACY_EVENT, urlInvitados: guestUrl(req, ev), urlProyector: projUrl(req, ev) };
    }));
    res.json({ presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v])), colorKeys: COLOR_KEYS, defaults: DEF, defaultEvent: DEFAULT_EVENT, events: events.sort((a, b) => (b.created || 0) - (a.created || 0)) });
  } catch (e) { fail(res, e); }
});
admin.put('/events/:slug', express.json({ limit: '30kb' }), async (req, res) => {
  const slug = String(req.params.slug).toLowerCase();
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) return res.status(400).json({ error: 'slug' });
  const b = req.body || {};
  if (!str(b.title, 60)) return res.status(400).json({ error: 'titulo' });
  if (b.code && !/^[A-Za-z0-9_-]{1,40}$/.test(b.code)) return res.status(400).json({ error: 'codigo' });
  try {
    await ensure(evStore);
    const prev = own(evStore.data, slug) || (slug === LEGACY_EVENT ? seedLegacy() : null);
    const ev = full({ ...b, created: (prev && prev.created) || Date.now(), updated: Date.now() }, slug);
    const { slug: _s, ...saved } = ev; evStore.data[slug] = saved;
    await enqueue(() => saveNow(evStore));
    res.json({ ...ev, urlInvitados: guestUrl(req, ev), urlProyector: projUrl(req, ev) });
  } catch (e) { fail(res, e); }
});
admin.get('/events/:slug/qr.svg', async (req, res) => {
  try {
    const ev = await getEvent(String(req.params.slug).toLowerCase());
    if (!ev) return res.status(404).json({ error: 'evento' });
    res.type('image/svg+xml').send(await qrSvg(req.query.kind === 'proyector' ? projUrl(req, ev) : guestUrl(req, ev)));
  } catch (e) { fail(res, e); }
});
app.use('/api/admin', admin);

// ----- API de cada evento
const evApi = express.Router({ mergeParams: true });
evApi.use(async (req, res, next) => {
  try {
    const ev = await getEvent(String(req.params.slug).toLowerCase());
    if (!ev) return res.status(404).json({ error: 'evento' });
    req.ev = ev; next();
  } catch (e) { fail(res, e); }
});
const needCode = (req, res, next) => (req.ev.code && !same(req.get('x-code') || '', req.ev.code) ? res.status(401).json({ error: 'codigo' }) : next());
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD } });
const REACTS = ['heart', 'laugh', 'fire', 'clap'];
const deny = kind => Object.assign(new Error(kind), { kind });

evApi.get('/config', (req, res) => {
  const ev = req.ev;
  res.json({ slug: ev.slug, kicker: ev.kicker, title: ev.title, date: ev.date, tagline: ev.tagline, footer: ev.footer, emoji: ev.emoji, messageTo: ev.messageTo,
    palette: palette(ev), needsCode: !!ev.code, retos: ev.retos, maxFotos: ev.maxFotos, maxRetos: ev.maxRetos });
});
evApi.get('/quota', async (req, res) => {
  const v = String(req.query.v || '');
  if (!VOTER_RE.test(v)) return res.sendStatus(400);
  try {
    const q = cuotasS(req.ev.slug); await ensure(q);
    const c = own(q.data, v) || { n: 0, r: 0, t: [] };
    res.json({ used: c.n, limit: req.ev.maxFotos, retosUsed: c.r, retosLimit: req.ev.maxRetos, retosDone: c.t });
  } catch (e) { fail(res, e); }
});
evApi.post('/upload', needCode, (req, res) => {
  upload.single('file')(req, res, async err => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code || 'error' });
    const ev = req.ev, f = req.file, ext = f && EXT[f.mimetype];
    if (!ext || f.mimetype.startsWith('video/')) return res.status(415).json({ error: 'tipo' }); // solo fotos
    const voter = String(req.body.voter || '');
    if (!VOTER_RE.test(voter)) return res.status(400).json({ error: 'voter' });
    let rt = -1;
    if (req.body.reto !== undefined && req.body.reto !== '') {
      if (!/^\d{1,2}$/.test(req.body.reto) || +req.body.reto >= ev.retos.length) return res.status(400).json({ error: 'reto' });
      rt = +req.body.reto;
    }
    const by = String(req.body.by || 'Invitado').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'Invitado';
    const name = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${by}${rt >= 0 ? '_r' + rt : ''}.${ext}`;
    try {
      await enqueue(async () => {
        const q = cuotasS(ev.slug); await ensure(q);
        const c = own(q.data, voter) || { n: 0, r: 0, t: [] };
        if ((await getNames(ev.slug)).length >= ev.maxTotal) throw deny('lleno');
        if (rt >= 0) { if (c.t.includes(rt)) throw deny('reto_hecho'); if (c.r >= ev.maxRetos) throw deny('limite_retos'); }
        else if (c.n >= ev.maxFotos) throw deny('limite');
        await putFile(ev.slug, name, f.buffer);
        if (rt >= 0) { c.r++; c.t.push(rt); } else c.n++;
        q.data[voter] = c; touch(q);
      });
      listCache.delete(ev.slug);
      res.json({ ok: true, name });
    } catch (e) {
      if (e.kind) return res.status(403).json({ error: e.kind });
      fail(res, e);
    }
  });
});
evApi.get('/list', async (req, res) => { try { res.json(await getNames(req.ev.slug)); } catch (e) { fail(res, e); } });

evApi.get('/reactions', async (req, res) => {
  try {
    const s = likesS(req.ev.slug); await ensure(s);
    const v = String(req.query.v || ''), counts = {}, mine = {};
    for (const [n, o] of Object.entries(s.data)) {
      counts[n] = {};
      for (const k of REACTS) { const a = o[k] || []; if (a.length) counts[n][k] = a.length; if (a.includes(v)) (mine[n] || (mine[n] = [])).push(k); }
    }
    res.json({ counts, mine });
  } catch (e) { fail(res, e); }
});
evApi.post('/react', needCode, express.json({ limit: '2kb' }), async (req, res) => {
  const { name, voter, kind } = req.body || {};
  if (!NAME_RE.test(name) || !REACTS.includes(kind) || !VOTER_RE.test(voter || '')) return res.sendStatus(400);
  try {
    const s = likesS(req.ev.slug); await ensure(s);
    if (!(await getNames(req.ev.slug)).includes(name)) return res.sendStatus(404);
    const o = s.data[name] || (s.data[name] = {}), arr = o[kind] || (o[kind] = []), i = arr.indexOf(voter);
    if (i >= 0) arr.splice(i, 1); else arr.push(voter);
    const count = arr.length;
    if (!count) delete o[kind];
    if (!Object.keys(o).length) delete s.data[name];
    touch(s); res.json({ on: i < 0, count });
  } catch (e) { fail(res, e); }
});

evApi.get('/guestbook', async (req, res) => {
  try { const s = msgsS(req.ev.slug); await ensure(s); res.json(s.data.slice().reverse()); } catch (e) { fail(res, e); }
});
evApi.post('/guestbook', needCode, express.json({ limit: '4kb' }), async (req, res) => {
  let text = String((req.body || {}).text || '').trim().slice(0, 300);
  while (Buffer.byteLength(text) > 600) text = text.slice(0, -1);
  const by = String((req.body || {}).by || 'Invitado').trim().slice(0, 30) || 'Invitado';
  if (!text) return res.sendStatus(400);
  try {
    const s = msgsS(req.ev.slug); await ensure(s);
    if (s.data.length >= 500) return res.status(429).json({ error: 'lleno' });
    s.data.push({ by, text, at: Date.now() }); touch(s); res.json({ ok: true });
  } catch (e) { fail(res, e); }
});
evApi.get('/qr.svg', async (req, res) => { // el QR del proyector: solo se entrega con la clave del evento
  if (req.ev.code && !same(String(req.query.c || ''), req.ev.code)) return res.status(401).json({ error: 'codigo' });
  try { res.type('image/svg+xml').send(await qrSvg(guestUrl(req, req.ev))); } catch (e) { fail(res, e); }
});
app.use('/api/:slug', evApi);

// ----- Fotos (con soporte de Range para iPhone)
async function sendMedia(req, res) {
  const { name } = req.params, slug = req.params.slug || '_';
  if (!NAME_RE.test(name)) return res.sendStatus(400);
  try {
    const ev = await getEvent(slug); if (!ev) return res.sendStatus(404);
    const buf = await getFile(ev.slug, name); if (!buf) return res.sendStatus(404);
    res.set({ 'Content-Type': MIME[name.split('.').pop()], 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' });
    if (req.query.dl) { res.set({ 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': buf.length }); return res.end(buf); }
    const rg = req.get('range');
    if (rg) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rg);
      let start = 0, end = buf.length - 1, ok = !!m && (m[1] !== '' || m[2] !== '');
      if (ok) {
        if (m[1] === '') { start = Math.max(0, buf.length - +m[2]); }
        else { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], buf.length - 1); }
        ok = start < buf.length && start <= end;
      }
      if (!ok) return res.status(416).set('Content-Range', `bytes */${buf.length}`).end();
      res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1 });
      return res.end(buf.subarray(start, end + 1));
    }
    res.set('Content-Length', buf.length); res.end(buf);
  } catch (e) { console.error(e.message); res.sendStatus(502); }
}
app.get('/media/:slug/:name', sendMedia);
app.get('/media/:name', sendMedia); // dirección antigua: evento por defecto

app.use((err, req, res, next) => { // JSON mal formado, etc.
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.status === 400 ? 'peticion' : 'error' });
});

if (require.main === module) app.listen(PORT, () => console.log('Listo en el puerto ' + PORT));
module.exports = { app, flushAll };
