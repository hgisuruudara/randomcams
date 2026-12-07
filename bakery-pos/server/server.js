'use strict';
// Bakery & cafe till: local server. Run on the laptop; phones open the
// address it prints. Everything is kept in data/bakery.db.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');
const { open, tx, isSqliteFile } = require('./db');
const { toCsv, toXlsx } = require('./export');
const { computeTotals } = require('../public/shared/calc.js');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.BAKERY_DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'bakery.db');
const PORT = Number(process.env.PORT || 8080);

let db = open(DB_FILE);

// ---------- small helpers ----------
const nowIso = () => new Date().toISOString();
function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function localTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
const J = (s, fallback) => { try { return s == null ? fallback : JSON.parse(s); } catch (_) { return fallback; } };
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new HttpError(400, msg); };

function getSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}
function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
}

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(String(pin), salt, 32).toString('hex');
}
function checkPin(pin, stored) {
  const [salt, hash] = String(stored).split(':');
  const test = crypto.scryptSync(String(pin), salt, 32);
  const ref = Buffer.from(hash, 'hex');
  return ref.length === test.length && crypto.timingSafeEqual(ref, test);
}
function validPin(pin) { return /^\d{4,8}$/.test(String(pin || '')); }

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

// ---------- live updates (Server-Sent Events) ----------
const clients = new Set();
function broadcast(topic, data = {}) {
  const msg = `data: ${JSON.stringify({ topic, ...data })}\n\n`;
  for (const c of clients) { try { c.write(msg); } catch (_) { /* dropped */ } }
}
setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n'); } catch (_) {} } }, 20000);

// ---------- days and order numbers ----------
function currentDay() {
  return db.prepare('SELECT * FROM days WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1').get() || null;
}
function openDay(by, eventId, openingFloat) {
  const s = getSettings();
  const ev = eventId !== undefined ? eventId : (s.last_event_id ? Number(s.last_event_id) : null);
  const r = db.prepare('INSERT INTO days(business_date, event_id, opened_at, opened_by, opening_float) VALUES (?, ?, ?, ?, ?)')
    .run(localDate(), ev || null, nowIso(), by || null, Math.max(0, Number(openingFloat) || 0));
  return db.prepare('SELECT * FROM days WHERE id = ?').get(r.lastInsertRowid);
}
function ensureDay(by) { return currentDay() || openDay(by); }

// ---------- serialisers ----------
function itemRow(r) {
  return {
    id: r.id, name: r.name, price: r.price, category: r.category, barcode: r.barcode || '',
    allergens: J(r.allergens, []), tax_rate: r.tax_rate, photo_v: r.photo_v,
    has_photo: !!r.photo_type, track_stock: !!r.track_stock, stock: r.stock,
    start_stock: r.start_stock, low_stock: r.low_stock, sold_out: !!r.sold_out,
    active: !!r.active, sort: r.sort,
  };
}
const ITEM_COLS = 'id, name, price, category, barcode, allergens, tax_rate, photo_v, photo_type, track_stock, stock, start_stock, low_stock, sold_out, active, sort';
function saleFull(id) {
  const s = db.prepare('SELECT * FROM sales WHERE id = ?').get(id);
  if (!s) return null;
  return saleWithLines(s);
}
function saleWithLines(s, linesBySale) {
  const lines = linesBySale ? (linesBySale.get(s.id) || [])
    : db.prepare('SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY id').all(s.id);
  return {
    ...s,
    refunded: !!s.refunded,
    offline: !!s.offline,
    taxes: J(s.taxes, []),
    lines: lines.map((l) => ({ ...l, free: !!l.free, addons: J(l.addons, []), components: J(l.components, []) })),
  };
}
function salesWithLines(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const map = new Map();
  // chunk to stay under SQLite's parameter limit
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const ls = db.prepare(`SELECT * FROM sale_lines WHERE sale_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id`).all(...chunk);
    for (const l of ls) { if (!map.has(l.sale_id)) map.set(l.sale_id, []); map.get(l.sale_id).push(l); }
  }
  return rows.map((s) => saleWithLines(s, map));
}

// ---------- sales ----------
const METHODS = ['cash', 'card', 'mobile'];

function cleanLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) bad('The order is empty.');
  if (lines.length > 200) bad('Too many lines.');
  return lines.map((l) => {
    const qty = Math.round(Number(l.qty));
    const unit = Math.round(Number(l.unit_price));
    if (!(qty >= 1 && qty <= 999)) bad('Bad quantity.');
    if (!(unit >= 0 && unit <= 10000000)) bad('Bad price.');
    const kind = l.kind === 'deal' ? 'deal' : l.kind === 'custom' ? 'custom' : 'item';
    return {
      kind,
      ref_id: l.ref_id == null ? null : Number(l.ref_id),
      name: String(l.name || '').slice(0, 80) || 'Item',
      qty,
      unit_price: unit,
      addons: Array.isArray(l.addons) ? l.addons.slice(0, 20).map((a) => ({ id: a.id, name: String(a.name || '').slice(0, 60), price: Math.round(Number(a.price) || 0) })) : [],
      note: String(l.note || '').slice(0, 120),
      free: !!l.free,
      tax_rate: Math.max(0, Math.min(100, Number(l.tax_rate) || 0)),
      components: Array.isArray(l.components) ? l.components.map(Number).filter(Number.isFinite).slice(0, 20) : [],
      category: String(l.category || '').slice(0, 30),
    };
  });
}

function applyStock(lines, sign) {
  // sign -1 = sell, +1 = put back
  const counts = new Map();
  for (const l of lines) {
    if (l.kind === 'item' && l.ref_id) counts.set(l.ref_id, (counts.get(l.ref_id) || 0) + l.qty);
    if (l.kind === 'deal') for (const c of l.components || []) counts.set(c, (counts.get(c) || 0) + l.qty);
  }
  let changed = false;
  for (const [id, n] of counts) {
    const it = db.prepare('SELECT id, track_stock, stock FROM items WHERE id = ?').get(id);
    if (!it || !it.track_stock) continue;
    const stock = it.stock + sign * n;
    db.prepare('UPDATE items SET stock = ?, sold_out = CASE WHEN ? <= 0 THEN 1 WHEN ? > 0 AND ? > 0 THEN 0 ELSE sold_out END, updated_at = ? WHERE id = ?')
      .run(stock, stock, stock, sign, nowIso(), id);
    changed = true;
  }
  return changed;
}

function createSale(body, sess) {
  const id = String(body.id || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) bad('Missing sale id.');
  const existing = db.prepare('SELECT id FROM sales WHERE id = ?').get(id);
  if (existing) return { sale: saleFull(id), duplicate: true };

  const lines = cleanLines(body.lines);
  const method = String(body.payment_method || '');
  if (!METHODS.includes(method)) bad('Choose cash, card or mobile.');
  const discount = body.discount && ['amount', 'percent'].includes(body.discount.type)
    ? { type: body.discount.type, value: Number(body.discount.value) || 0, note: String(body.discount.note || '').slice(0, 120) }
    : null;
  const totals = computeTotals(lines, discount);
  const tendered = method === 'cash' && body.tendered != null ? Math.max(0, Math.round(Number(body.tendered) || 0)) : null;
  const change = tendered != null ? Math.max(0, tendered - totals.total) : null;

  let createdAt = nowIso();
  if (body.offline && body.created_at) {
    const t = Date.parse(body.created_at);
    if (Number.isFinite(t) && Math.abs(Date.now() - t) < 3 * 86400000) createdAt = new Date(t).toISOString();
  }

  let stockChanged = false;
  const saleId = tx(db, () => {
    let day = null;
    if (body.day_id) day = db.prepare('SELECT * FROM days WHERE id = ?').get(Number(body.day_id)) || null;
    if (!day || (day.closed_at && !body.offline)) day = ensureDay(sess.staff_name);

    // Order numbers come only from the server, so they are unique per day.
    // Sales taken offline keep the short label the customer was given (e.g. B3).
    const orderNo = day.next_order_no;
    db.prepare('UPDATE days SET next_order_no = next_order_no + 1 WHERE id = ?').run(day.id);
    const invoiceNo = (db.prepare('SELECT COALESCE(MAX(invoice_no), 0) AS m FROM sales').get().m) + 1;

    const label = body.offline && /^[A-Z][0-9]{1,4}$/.test(String(body.order_label || '')) ? String(body.order_label) : null;
    db.prepare(`INSERT INTO sales (id, invoice_no, day_id, order_no, order_label, created_at, staff_name, device_id, reg_no,
      customer_name, subtotal, discount_type, discount_value, discount_amount, discount_note, total, tax_total, taxes,
      payment_method, tendered, change_given, status, offline)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(
      id, invoiceNo, day.id, orderNo, label, createdAt, sess.staff_name, sess.device_id, sess.reg_no,
      String(body.customer_name || '').slice(0, 40) || null,
      totals.subtotal, discount ? discount.type : null, discount ? discount.value : null,
      totals.discountAmount, discount ? discount.note : null, totals.total, totals.taxTotal,
      JSON.stringify(totals.taxes), method, tendered, change, body.offline ? 1 : 0);

    const ins = db.prepare(`INSERT INTO sale_lines (sale_id, kind, ref_id, name, qty, unit_price, addons, note, free, line_total, tax_rate, components, category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const l of lines) {
      ins.run(id, l.kind, l.ref_id, l.name, l.qty, l.unit_price, JSON.stringify(l.addons), l.note || null,
        l.free ? 1 : 0, l.free ? 0 : l.qty * l.unit_price, l.tax_rate, JSON.stringify(l.components), l.category || null);
    }
    stockChanged = applyStock(lines, -1);
    return id;
  });
  broadcast('sales', { event: 'new', id: saleId });
  if (stockChanged) broadcast('menu');
  return { sale: saleFull(saleId) };
}

// ---------- reports ----------
function daysInRange(from, to) {
  return db.prepare('SELECT * FROM days WHERE business_date >= ? AND business_date <= ? ORDER BY business_date, id').all(from, to);
}
function summarize(dayIds) {
  const empty = {
    orders: 0, total: 0, by_method: { cash: 0, card: 0, mobile: 0 }, count_by_method: { cash: 0, card: 0, mobile: 0 },
    refunds: 0, refund_total: 0, refund_by_method: { cash: 0, card: 0, mobile: 0 }, discounts: 0, tax_total: 0,
    taxes: [], best: [], average: 0, costs: 0,
  };
  if (!dayIds.length) return empty;
  const ph = dayIds.map(() => '?').join(',');
  const sales = db.prepare(`SELECT id, total, payment_method, refunded, discount_amount, tax_total, taxes FROM sales WHERE day_id IN (${ph})`).all(...dayIds);
  const r = empty;
  const taxMap = new Map();
  for (const s of sales) {
    if (s.refunded) {
      r.refunds += 1; r.refund_total += s.total;
      r.refund_by_method[s.payment_method] = (r.refund_by_method[s.payment_method] || 0) + s.total;
      continue;
    }
    r.orders += 1; r.total += s.total; r.discounts += s.discount_amount; r.tax_total += s.tax_total;
    r.by_method[s.payment_method] = (r.by_method[s.payment_method] || 0) + s.total;
    r.count_by_method[s.payment_method] = (r.count_by_method[s.payment_method] || 0) + 1;
    for (const t of J(s.taxes, [])) {
      const k = String(t.rate);
      const cur = taxMap.get(k) || { rate: t.rate, gross: 0, tax: 0, net: 0 };
      cur.gross += t.gross; cur.tax += t.tax; cur.net += t.net;
      taxMap.set(k, cur);
    }
  }
  r.taxes = [...taxMap.values()].sort((a, b) => b.rate - a.rate);
  r.average = r.orders ? Math.round(r.total / r.orders) : 0;
  r.best = db.prepare(`SELECT l.kind, l.ref_id, l.name, SUM(l.qty) AS qty, SUM(l.line_total) AS amount
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    WHERE s.day_id IN (${ph}) AND s.refunded = 0
    GROUP BY l.kind, l.name ORDER BY qty DESC, amount DESC LIMIT 15`).all(...dayIds);
  r.costs = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS c FROM costs WHERE day_id IN (${ph})`).get(...dayIds).c;
  return r;
}
function expectedCash(day) {
  const cash = db.prepare("SELECT COALESCE(SUM(total), 0) AS t FROM sales WHERE day_id = ? AND payment_method = 'cash' AND refunded = 0").get(day.id).t;
  return day.opening_float + cash;
}
function dayReport(day) {
  if (!day) return null;
  const ev = day.event_id ? db.prepare('SELECT * FROM events WHERE id = ?').get(day.event_id) : null;
  return {
    day: { ...day, leftovers: J(day.leftovers, null) },
    event: ev || null,
    summary: summarize([day.id]),
    expected_cash: expectedCash(day),
    costs: db.prepare('SELECT * FROM costs WHERE day_id = ? ORDER BY id').all(day.id),
  };
}
function weekKey(dateStr) {
  // ISO week: Monday start
  const d = new Date(dateStr + 'T12:00:00');
  const day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day);
  return localDate(d);
}
function periodReport(from, to, group) {
  const days = daysInRange(from, to);
  const buckets = new Map();
  for (const d of days) {
    const key = group === 'month' ? d.business_date.slice(0, 7) : group === 'week' ? weekKey(d.business_date) : d.business_date;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(d.id);
  }
  const rows = [...buckets.entries()].map(([key, ids]) => {
    const s = summarize(ids);
    return { period: key, days: ids.length, orders: s.orders, total: s.total, cash: s.by_method.cash, card: s.by_method.card,
      mobile: s.by_method.mobile, refunds: s.refund_total, tax: s.tax_total, costs: s.costs };
  });
  return { from, to, group, rows, summary: summarize(days.map((d) => d.id)) };
}
function eventsReport(from, to) {
  const days = daysInRange(from, to);
  const evs = new Map();
  for (const d of days) {
    const k = d.event_id || 0;
    if (!evs.has(k)) evs.set(k, []);
    evs.get(k).push(d);
  }
  return [...evs.entries()].map(([eid, ds]) => {
    const ev = eid ? db.prepare('SELECT * FROM events WHERE id = ?').get(eid) : null;
    const s = summarize(ds.map((d) => d.id));
    const takingsExTax = s.total - s.tax_total;
    return {
      event_id: eid || null, name: ev ? ev.name : 'No event', location: ev ? ev.location : '',
      days: ds.length, orders: s.orders, total: s.total, tax: s.tax_total, costs: s.costs,
      profit: takingsExTax - s.costs, average_per_day: ds.length ? Math.round(s.total / ds.length) : 0,
    };
  }).sort((a, b) => b.total - a.total);
}

// ---------- backup ----------
function backupDir() {
  const s = getSettings();
  return s.backup_dir && s.backup_dir.trim() ? s.backup_dir.trim() : path.join(DATA_DIR, 'backups');
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${localDate(d)}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function backupNow(reason) {
  const name = `bakery-${stamp()}-${reason}.db`;
  let dir = backupDir();
  let warning = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    warning = `Could not use backup folder ${dir} (${e.code || e.message}). Saved to the local backups folder instead.`;
    dir = path.join(DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
  }
  let file = path.join(dir, name);
  try {
    db.prepare('VACUUM INTO ?').run(file);
  } catch (e) {
    if (dir === path.join(DATA_DIR, 'backups')) throw e;
    warning = `Could not write to ${dir} (${e.code || e.message}). Saved to the local backups folder instead.`;
    dir = path.join(DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, name);
    db.prepare('VACUUM INTO ?').run(file);
  }
  setSetting('last_backup', JSON.stringify({ at: nowIso(), file, warning }));
  return { file, warning };
}
function listBackups() {
  const dirs = [...new Set([backupDir(), path.join(DATA_DIR, 'backups')])];
  const out = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const n of names) {
      if (!/\.db$/i.test(n)) continue;
      try {
        const st = fs.statSync(path.join(dir, n));
        out.push({ name: n, dir, size: st.size, modified: st.mtime.toISOString() });
      } catch (_) { /* skip */ }
    }
  }
  return out.sort((a, b) => b.modified.localeCompare(a.modified));
}
function restoreFrom(file) {
  if (!isSqliteFile(file)) bad('That file is not a backup from this app.');
  const safety = backupNow('before-restore');
  db.close();
  try {
    fs.copyFileSync(file, DB_FILE);
  } finally {
    db = open(DB_FILE);
  }
  broadcast('reload');
  return { safety: safety.file };
}
// Daily automatic backup at the chosen time, once per day.
setInterval(() => {
  try {
    const s = getSettings();
    const today = localDate();
    if (s.last_auto_backup === today) return;
    if (localTime() < (s.backup_time || '23:30')) return;
    const r = backupNow('auto');
    setSetting('last_auto_backup', today);
    console.log('Automatic backup:', r.file, r.warning || '');
  } catch (e) {
    console.error('Automatic backup failed:', e.message);
  }
}, 60 * 1000).unref();

// ---------- printing through the laptop ----------
function printRaw(buf) {
  const target = (getSettings().printer_target || '').trim();
  if (!target) bad('No printer is set up on the laptop. Add one in Settings > Printer.');
  return new Promise((resolve, reject) => {
    if (target.startsWith('cmd:')) {
      const tmp = path.join(os.tmpdir(), `receipt-${Date.now()}.bin`);
      fs.writeFileSync(tmp, buf);
      const cmd = target.slice(4).trim().split('{file}').join(`"${tmp}"`);
      exec(cmd, { timeout: 20000, windowsHide: true }, (err, _out, stderr) => {
        fs.unlink(tmp, () => {});
        if (err) reject(new HttpError(500, 'Print command failed: ' + (stderr || err.message).toString().slice(0, 200)));
        else resolve();
      });
    } else {
      fs.writeFile(target, buf, (err) => {
        if (err) reject(new HttpError(500, `Could not write to printer ${target}: ${err.code || err.message}`));
        else resolve();
      });
    }
  });
}

// ---------- auth ----------
const failed = new Map(); // ip -> { n, until }
function sessionFrom(req, url) {
  const token = req.headers['x-token'] || url.searchParams.get('token');
  if (!token) return null;
  const s = db.prepare(`SELECT s.token, s.device_id, st.id AS staff_id, st.name AS staff_name, st.role, st.active, d.reg_no, d.name AS device_name
    FROM sessions s JOIN staff st ON st.id = s.staff_id LEFT JOIN devices d ON d.id = s.device_id WHERE s.token = ?`).get(String(token));
  if (!s || !s.active) return null;
  return s;
}
function requireOwner(sess) { if (sess.role !== 'owner') throw new HttpError(403, 'Only an owner can do this.'); }

// ---------- HTTP plumbing ----------
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf || typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Upload too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readBody(req);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch (_) { bad('Bad JSON.'); }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // single page app: unknown paths get the app
      if (!path.extname(p)) return serveStatic(req, res, new URL('/', url));
      return send(res, 404, 'Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, pattern, handler, ...opts });

route('GET', /^\/api\/status$/, () => {
  const s = getSettings();
  return { setup_done: db.prepare('SELECT count(*) AS n FROM staff').get().n > 0, shop_name: s.shop_name, version: 1 };
}, { open: true });

route('POST', /^\/api\/setup$/, async ({ req }) => {
  if (db.prepare('SELECT count(*) AS n FROM staff').get().n > 0) throw new HttpError(409, 'Already set up.');
  const b = await readJson(req);
  if (!String(b.owner_name || '').trim()) bad('Enter your name.');
  if (!validPin(b.pin)) bad('The PIN must be 4 to 8 digits.');
  tx(db, () => {
    if (b.shop_name) setSetting('shop_name', String(b.shop_name).slice(0, 60));
    db.prepare("INSERT INTO staff(name, pin_hash, role) VALUES (?, ?, 'owner')").run(String(b.owner_name).trim().slice(0, 30), hashPin(b.pin));
    if (b.sample) seedSample();
  });
  return { ok: true };
}, { open: true });

route('POST', /^\/api\/login$/, async ({ req }) => {
  const ip = req.socket.remoteAddress || '';
  const f = failed.get(ip);
  if (f && f.until > Date.now()) throw new HttpError(429, `Too many wrong PINs. Try again in ${Math.ceil((f.until - Date.now()) / 1000)} seconds.`);
  const b = await readJson(req);
  const pin = String(b.pin || '');
  const staff = db.prepare('SELECT * FROM staff WHERE active = 1').all().find((s) => checkPin(pin, s.pin_hash));
  if (!staff) {
    const cur = failed.get(ip) || { n: 0, until: 0 };
    cur.n += 1;
    if (cur.n >= 5) { cur.until = Date.now() + 30000; cur.n = 0; }
    failed.set(ip, cur);
    throw new HttpError(401, 'Wrong PIN.');
  }
  failed.delete(ip);
  const deviceId = /^[A-Za-z0-9-]{8,64}$/.test(String(b.device_id || '')) ? String(b.device_id) : crypto.randomUUID();
  const deviceName = String(b.device_name || '').slice(0, 40) || 'Device';
  tx(db, () => {
    const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
    if (!d) {
      const reg = db.prepare('SELECT COALESCE(MAX(reg_no), 0) + 1 AS r FROM devices').get().r;
      db.prepare('INSERT INTO devices(id, name, reg_no, last_seen) VALUES (?, ?, ?, ?)').run(deviceId, deviceName, reg, nowIso());
    } else {
      db.prepare('UPDATE devices SET name = ?, last_seen = ? WHERE id = ?').run(deviceName, nowIso(), deviceId);
    }
  });
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions(token, staff_id, device_id, created_at, last_seen) VALUES (?, ?, ?, ?, ?)').run(token, staff.id, deviceId, nowIso(), nowIso());
  return { token, device_id: deviceId };
}, { open: true });

route('POST', /^\/api\/logout$/, ({ sess }) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(sess.token);
  return { ok: true };
});

function bootstrap(sess) {
  const s = getSettings();
  return {
    me: { name: sess.staff_name, role: sess.role, staff_id: sess.staff_id },
    device: { id: sess.device_id, reg_no: sess.reg_no, name: sess.device_name },
    settings: s,
    items: db.prepare(`SELECT ${ITEM_COLS} FROM items ORDER BY sort, name`).all().map(itemRow),
    addons: db.prepare('SELECT * FROM addons ORDER BY sort, name').all().map((a) => ({ ...a, active: !!a.active, categories: J(a.categories, []) })),
    deals: db.prepare('SELECT * FROM deals ORDER BY name').all().map((d) => ({ ...d, active: !!d.active, sold_out: !!d.sold_out, item_ids: J(d.item_ids, []) })),
    menus: db.prepare('SELECT * FROM menus ORDER BY name').all().map((m) => ({ ...m, item_ids: J(m.item_ids, []), deal_ids: J(m.deal_ids, []) })),
    events: db.prepare('SELECT * FROM events ORDER BY active DESC, name').all(),
    day: currentDay(),
    lan: lanAddresses().map((a) => `http://${a}:${PORT}`),
    server_time: nowIso(),
  };
}
route('GET', /^\/api\/bootstrap$/, ({ sess }) => bootstrap(sess));

route('GET', /^\/api\/stream$/, ({ req, res }) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  res.write(`data: ${JSON.stringify({ topic: 'hello' })}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
  return undefined;
}, { raw: true });

// ---- settings ----
const EDITABLE_SETTINGS = ['shop_name', 'shop_address', 'shop_phone', 'shop_email', 'tax_id_label', 'tax_id', 'tax_name',
  'default_tax_rate', 'currency', 'receipt_footer', 'total_label', 'categories', 'allergens', 'backup_dir', 'backup_time',
  'printer_target', 'sound_new_order'];
route('PUT', /^\/api\/settings$/, async ({ req, sess }) => {
  requireOwner(sess);
  const b = await readJson(req);
  tx(db, () => {
    for (const k of EDITABLE_SETTINGS) if (b[k] !== undefined) setSetting(k, typeof b[k] === 'string' ? b[k].slice(0, 2000) : JSON.stringify(b[k]));
  });
  broadcast('settings');
  return getSettings();
});

// ---- staff ----
route('GET', /^\/api\/staff$/, ({ sess }) => {
  requireOwner(sess);
  return db.prepare('SELECT id, name, role, active FROM staff ORDER BY name').all();
});
route('POST', /^\/api\/staff$/, async ({ req, sess }) => {
  requireOwner(sess);
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 30);
  if (!name) bad('Enter a name.');
  if (!validPin(b.pin)) bad('The PIN must be 4 to 8 digits.');
  if (db.prepare('SELECT pin_hash FROM staff').all().some((s) => checkPin(b.pin, s.pin_hash))) bad('Someone already uses that PIN.');
  db.prepare('INSERT INTO staff(name, pin_hash, role) VALUES (?, ?, ?)').run(name, hashPin(b.pin), b.role === 'owner' ? 'owner' : 'staff');
  return { ok: true };
});
route('PUT', /^\/api\/staff\/(\d+)$/, async ({ req, sess, m }) => {
  requireOwner(sess);
  const id = Number(m[1]);
  const b = await readJson(req);
  const st = db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (!st) throw new HttpError(404, 'Not found.');
  if (b.pin) {
    if (!validPin(b.pin)) bad('The PIN must be 4 to 8 digits.');
    if (db.prepare('SELECT id, pin_hash FROM staff WHERE id != ?').all(id).some((s) => checkPin(b.pin, s.pin_hash))) bad('Someone already uses that PIN.');
  }
  const role = b.role ? (b.role === 'owner' ? 'owner' : 'staff') : st.role;
  const active = b.active === undefined ? st.active : (b.active ? 1 : 0);
  if (st.role === 'owner' && (role !== 'owner' || !active)) {
    const owners = db.prepare("SELECT count(*) AS n FROM staff WHERE role = 'owner' AND active = 1 AND id != ?").get(id).n;
    if (owners === 0) bad('Keep at least one active owner.');
  }
  db.prepare('UPDATE staff SET name = ?, role = ?, active = ?, pin_hash = ? WHERE id = ?').run(
    String(b.name || st.name).trim().slice(0, 30), role, active, b.pin ? hashPin(b.pin) : st.pin_hash, id);
  if (!active) db.prepare('DELETE FROM sessions WHERE staff_id = ?').run(id);
  return { ok: true };
});

// ---- items ----
function cleanItem(b, old = {}) {
  const v = { ...old, ...b };
  const name = String(v.name || '').trim().slice(0, 60);
  if (!name) bad('Enter a name.');
  const price = Math.round(Number(v.price));
  if (!(price >= 0)) bad('Enter a price.');
  return {
    name, price,
    category: String(v.category || 'food').slice(0, 30),
    barcode: String(v.barcode || '').trim().slice(0, 40) || null,
    allergens: JSON.stringify(Array.isArray(v.allergens) ? v.allergens.map(String).slice(0, 20) : J(v.allergens, [])),
    tax_rate: v.tax_rate === '' || v.tax_rate == null ? null : Math.max(0, Math.min(100, Number(v.tax_rate) || 0)),
    track_stock: v.track_stock ? 1 : 0,
    stock: Math.round(Number(v.stock) || 0),
    low_stock: Math.max(0, Math.round(Number(v.low_stock) || 0)),
    sold_out: v.sold_out ? 1 : 0,
    active: v.active === undefined || v.active ? 1 : 0,
    sort: Math.round(Number(v.sort) || 0),
  };
}
route('POST', /^\/api\/items$/, async ({ req }) => {
  const b = await readJson(req);
  const it = cleanItem(b);
  if (it.barcode && db.prepare('SELECT 1 FROM items WHERE barcode = ? AND active = 1').get(it.barcode)) bad('Another item already has that barcode.');
  const r = db.prepare(`INSERT INTO items (name, price, category, barcode, allergens, tax_rate, track_stock, stock, start_stock, low_stock, sold_out, active, sort, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(it.name, it.price, it.category, it.barcode, it.allergens, it.tax_rate,
    it.track_stock, it.stock, it.stock, it.low_stock, it.sold_out, it.active, it.sort, nowIso());
  broadcast('menu');
  return itemRow(db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(r.lastInsertRowid));
});
route('PUT', /^\/api\/items\/(\d+)$/, async ({ req, m }) => {
  const id = Number(m[1]);
  const old = db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(id);
  if (!old) throw new HttpError(404, 'Not found.');
  const b = await readJson(req);
  const it = cleanItem(b, itemRow(old));
  if (it.barcode && db.prepare('SELECT 1 FROM items WHERE barcode = ? AND active = 1 AND id != ?').get(it.barcode, id)) bad('Another item already has that barcode.');
  // A stock count typed in by hand becomes the new starting count.
  const startStock = b.stock !== undefined && Number(b.stock) !== old.stock ? it.stock : old.start_stock;
  let soldOut = it.sold_out;
  if (b.stock !== undefined && it.track_stock && it.stock > 0 && b.sold_out === undefined) soldOut = 0;
  if (it.track_stock && it.stock <= 0) soldOut = 1;
  db.prepare(`UPDATE items SET name=?, price=?, category=?, barcode=?, allergens=?, tax_rate=?, track_stock=?, stock=?, start_stock=?, low_stock=?, sold_out=?, active=?, sort=?, updated_at=? WHERE id=?`)
    .run(it.name, it.price, it.category, it.barcode, it.allergens, it.tax_rate, it.track_stock, it.stock, startStock, it.low_stock,
      soldOut, it.active, it.sort, nowIso(), id);
  broadcast('menu');
  return itemRow(db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(id));
});
route('DELETE', /^\/api\/items\/(\d+)$/, ({ m }) => {
  // Kept in the database so old sales still make sense; hidden from the menu.
  db.prepare('UPDATE items SET active = 0, barcode = NULL, updated_at = ? WHERE id = ?').run(nowIso(), Number(m[1]));
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/items\/(\d+)\/soldout$/, async ({ req, m }) => {
  const b = await readJson(req);
  db.prepare('UPDATE items SET sold_out = ?, updated_at = ? WHERE id = ?').run(b.sold_out ? 1 : 0, nowIso(), Number(m[1]));
  broadcast('menu');
  return { ok: true };
});
route('PUT', /^\/api\/items\/(\d+)\/photo$/, async ({ req, m }) => {
  const b = await readJson(req);
  const id = Number(m[1]);
  if (!b.data) {
    db.prepare('UPDATE items SET photo = NULL, photo_type = NULL, photo_v = photo_v + 1 WHERE id = ?').run(id);
  } else {
    const mm = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(b.data));
    if (!mm) bad('Photo must be a JPEG, PNG or WebP image.');
    const buf = Buffer.from(mm[2], 'base64');
    if (buf.length > 1024 * 1024) bad('Photo is too large.');
    db.prepare('UPDATE items SET photo = ?, photo_type = ?, photo_v = photo_v + 1 WHERE id = ?').run(buf, mm[1], id);
  }
  broadcast('menu');
  return { ok: true };
});
route('GET', /^\/api\/photo\/(\d+)$/, ({ res, m }) => {
  const r = db.prepare('SELECT photo, photo_type FROM items WHERE id = ?').get(Number(m[1]));
  if (!r || !r.photo) return send(res, 404, 'No photo');
  res.writeHead(200, { 'Content-Type': r.photo_type, 'Cache-Control': 'public, max-age=31536000, immutable' });
  res.end(Buffer.from(r.photo));
  return undefined;
}, { raw: true, open: true });

// Bulk stock counts (start of day)
route('POST', /^\/api\/stock$/, async ({ req }) => {
  const b = await readJson(req);
  if (!Array.isArray(b.items)) bad('Nothing to save.');
  tx(db, () => {
    for (const it of b.items) {
      const stock = Math.round(Number(it.stock) || 0);
      db.prepare('UPDATE items SET track_stock = ?, stock = ?, start_stock = ?, low_stock = ?, sold_out = CASE WHEN ? = 1 AND ? <= 0 THEN 1 WHEN ? = 1 AND ? > 0 THEN 0 ELSE sold_out END, updated_at = ? WHERE id = ?')
        .run(it.track_stock ? 1 : 0, stock, stock, Math.max(0, Math.round(Number(it.low_stock) || 0)),
          it.track_stock ? 1 : 0, stock, it.track_stock ? 1 : 0, stock, nowIso(), Number(it.id));
    }
  });
  broadcast('menu');
  return { ok: true };
});

// ---- add-ons, deals, menus, events: simple lists ----
route('POST', /^\/api\/addons(?:\/(\d+))?$/, async ({ req, m }) => {
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 40);
  if (!name) bad('Enter a name.');
  const price = Math.round(Number(b.price));
  if (!(price >= 0)) bad('Enter a price.');
  const cats = JSON.stringify(Array.isArray(b.categories) ? b.categories.map(String) : []);
  if (m[1]) db.prepare('UPDATE addons SET name=?, price=?, categories=?, active=? WHERE id=?').run(name, price, cats, b.active === false ? 0 : 1, Number(m[1]));
  else db.prepare('INSERT INTO addons(name, price, categories) VALUES (?, ?, ?)').run(name, price, cats);
  broadcast('menu');
  return { ok: true };
});
route('DELETE', /^\/api\/addons\/(\d+)$/, ({ m }) => {
  db.prepare('DELETE FROM addons WHERE id = ?').run(Number(m[1]));
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/deals(?:\/(\d+))?$/, async ({ req, m }) => {
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) bad('Enter a name.');
  const price = Math.round(Number(b.price));
  if (!(price >= 0)) bad('Enter a price.');
  const ids = Array.isArray(b.item_ids) ? b.item_ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length < 2) bad('Pick at least two items for a meal deal.');
  const rate = b.tax_rate === '' || b.tax_rate == null ? null : Number(b.tax_rate);
  if (m[1]) db.prepare('UPDATE deals SET name=?, price=?, item_ids=?, tax_rate=?, sold_out=?, active=? WHERE id=?')
    .run(name, price, JSON.stringify(ids), rate, b.sold_out ? 1 : 0, b.active === false ? 0 : 1, Number(m[1]));
  else db.prepare('INSERT INTO deals(name, price, item_ids, tax_rate) VALUES (?, ?, ?, ?)').run(name, price, JSON.stringify(ids), rate);
  broadcast('menu');
  return { ok: true };
});
route('DELETE', /^\/api\/deals\/(\d+)$/, ({ m }) => {
  db.prepare('UPDATE deals SET active = 0 WHERE id = ?').run(Number(m[1]));
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/deals\/(\d+)\/soldout$/, async ({ req, m }) => {
  const b = await readJson(req);
  db.prepare('UPDATE deals SET sold_out = ? WHERE id = ?').run(b.sold_out ? 1 : 0, Number(m[1]));
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/menus(?:\/(\d+))?$/, async ({ req, m }) => {
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) bad('Enter a name.');
  const items = JSON.stringify(Array.isArray(b.item_ids) ? b.item_ids.map(Number) : []);
  const deals = JSON.stringify(Array.isArray(b.deal_ids) ? b.deal_ids.map(Number) : []);
  let id = Number(m[1]);
  if (id) db.prepare('UPDATE menus SET name=?, item_ids=?, deal_ids=? WHERE id=?').run(name, items, deals, id);
  else id = Number(db.prepare('INSERT INTO menus(name, item_ids, deal_ids) VALUES (?, ?, ?)').run(name, items, deals).lastInsertRowid);
  broadcast('menu');
  return { id };
});
route('DELETE', /^\/api\/menus\/(\d+)$/, ({ m }) => {
  const id = Number(m[1]);
  db.prepare('DELETE FROM menus WHERE id = ?').run(id);
  if (getSettings().active_menu_id === String(id)) setSetting('active_menu_id', '0');
  broadcast('menu');
  broadcast('settings');
  return { ok: true };
});
route('POST', /^\/api\/menus\/(\d+)\/activate$/, ({ m }) => {
  setSetting('active_menu_id', String(Number(m[1])));
  broadcast('settings');
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/events(?:\/(\d+))?$/, async ({ req, m }) => {
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) bad('Enter a name.');
  let id = Number(m[1]);
  if (id) db.prepare('UPDATE events SET name=?, location=?, notes=?, active=? WHERE id=?')
    .run(name, String(b.location || '').slice(0, 80), String(b.notes || '').slice(0, 300), b.active === false ? 0 : 1, id);
  else id = Number(db.prepare('INSERT INTO events(name, location, notes, created_at) VALUES (?, ?, ?, ?)')
    .run(name, String(b.location || '').slice(0, 80), String(b.notes || '').slice(0, 300), nowIso()).lastInsertRowid);
  broadcast('day');
  broadcast('menu');
  return { id };
});

// ---- selling day ----
route('GET', /^\/api\/day(?:\/(\d+))?$/, ({ m }) => {
  const day = m[1] ? db.prepare('SELECT * FROM days WHERE id = ?').get(Number(m[1])) : (currentDay() || db.prepare('SELECT * FROM days ORDER BY id DESC LIMIT 1').get());
  return dayReport(day || null);
});
route('POST', /^\/api\/day\/open$/, async ({ req, sess }) => {
  const b = await readJson(req);
  if (currentDay()) bad('A day is already open. Close it first.');
  const evId = b.event_id ? Number(b.event_id) : null;
  if (evId) setSetting('last_event_id', evId);
  const day = openDay(sess.staff_name, evId, b.opening_float);
  broadcast('day');
  return day;
});
route('POST', /^\/api\/day\/update$/, async ({ req }) => {
  const b = await readJson(req);
  const day = currentDay();
  if (!day) bad('No day is open.');
  const evId = b.event_id ? Number(b.event_id) : null;
  setSetting('last_event_id', evId || '');
  db.prepare('UPDATE days SET event_id = ?, opening_float = ? WHERE id = ?').run(evId, Math.max(0, Math.round(Number(b.opening_float ?? day.opening_float) || 0)), day.id);
  broadcast('day');
  return { ok: true };
});
route('POST', /^\/api\/day\/close$/, async ({ req, sess }) => {
  const b = await readJson(req);
  const day = currentDay();
  if (!day) bad('No day is open.');
  const counted = Math.round(Number(b.counted_cash));
  if (!(counted >= 0)) bad('Enter the cash you counted.');
  const open = db.prepare("SELECT count(*) AS n FROM sales WHERE day_id = ? AND status IN ('open','ready') AND refunded = 0").get(day.id).n;
  const expected = expectedCash(day);
  const leftovers = db.prepare('SELECT id, name, start_stock, stock FROM items WHERE track_stock = 1 AND active = 1 ORDER BY name').all();
  tx(db, () => {
    db.prepare("UPDATE sales SET status = 'collected', collected_at = ? WHERE day_id = ? AND status IN ('open','ready')").run(nowIso(), day.id);
    db.prepare('UPDATE days SET closed_at=?, closed_by=?, expected_cash=?, counted_cash=?, cash_difference=?, close_note=?, leftovers=? WHERE id=?')
      .run(nowIso(), sess.staff_name, expected, counted, counted - expected, String(b.note || '').slice(0, 300), JSON.stringify(leftovers), day.id);
  });
  let backup = null;
  try {
    backup = backupNow('close');
    db.prepare('UPDATE days SET backup_file = ? WHERE id = ?').run(backup.file, day.id);
    setSetting('last_auto_backup', localDate());
  } catch (e) {
    backup = { error: e.message };
  }
  broadcast('day');
  broadcast('sales');
  return { report: dayReport(db.prepare('SELECT * FROM days WHERE id = ?').get(day.id)), backup, open_orders_closed: open };
});
route('GET', /^\/api\/days$/, ({ url }) => {
  const limit = Math.min(500, Number(url.searchParams.get('limit')) || 60);
  return db.prepare(`SELECT d.*, e.name AS event_name, (SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.day_id = d.id AND s.refunded = 0) AS total,
    (SELECT count(*) FROM sales s WHERE s.day_id = d.id AND s.refunded = 0) AS orders
    FROM days d LEFT JOIN events e ON e.id = d.event_id ORDER BY d.id DESC LIMIT ?`).all(limit);
});
route('POST', /^\/api\/costs$/, async ({ req }) => {
  const b = await readJson(req);
  const dayId = Number(b.day_id) || (currentDay() || {}).id;
  if (!dayId) bad('Open a day first.');
  const desc = String(b.description || '').trim().slice(0, 80);
  const amount = Math.round(Number(b.amount));
  if (!desc) bad('Describe the cost.');
  if (!(amount > 0)) bad('Enter an amount.');
  db.prepare('INSERT INTO costs(day_id, description, amount, created_at) VALUES (?, ?, ?, ?)').run(dayId, desc, amount, nowIso());
  broadcast('day');
  return { ok: true };
});
route('DELETE', /^\/api\/costs\/(\d+)$/, ({ m }) => {
  db.prepare('DELETE FROM costs WHERE id = ?').run(Number(m[1]));
  broadcast('day');
  return { ok: true };
});

// ---- sales ----
route('POST', /^\/api\/sales$/, async ({ req, sess }) => createSale(await readJson(req), sess));
route('GET', /^\/api\/sales$/, ({ url }) => {
  const q = url.searchParams;
  let rows;
  if (q.get('day_id')) rows = db.prepare('SELECT * FROM sales WHERE day_id = ? ORDER BY created_at DESC').all(Number(q.get('day_id')));
  else if (q.get('queue')) {
    const day = currentDay();
    rows = day ? db.prepare("SELECT * FROM sales WHERE day_id = ? AND refunded = 0 AND (status IN ('open','ready') OR (status = 'collected' AND collected_at > ?)) ORDER BY created_at").all(day.id, new Date(Date.now() - 15 * 60000).toISOString()) : [];
  } else {
    const from = q.get('from') || localDate();
    const to = q.get('to') || from;
    rows = db.prepare('SELECT s.* FROM sales s JOIN days d ON d.id = s.day_id WHERE d.business_date >= ? AND d.business_date <= ? ORDER BY s.created_at DESC LIMIT 2000').all(from, to);
  }
  return salesWithLines(rows);
});
route('GET', /^\/api\/sales\/([A-Za-z0-9-]+)$/, ({ m }) => {
  const s = saleFull(m[1]);
  if (!s) throw new HttpError(404, 'Not found.');
  return s;
});
route('POST', /^\/api\/sales\/([A-Za-z0-9-]+)\/status$/, async ({ req, m }) => {
  const b = await readJson(req);
  const status = String(b.status);
  if (!['open', 'ready', 'collected'].includes(status)) bad('Bad status.');
  const s = db.prepare('SELECT * FROM sales WHERE id = ?').get(m[1]);
  if (!s) throw new HttpError(404, 'Not found.');
  const t = nowIso();
  db.prepare('UPDATE sales SET status = ?, ready_at = CASE WHEN ? = \'ready\' THEN ? WHEN ? = \'open\' THEN NULL ELSE ready_at END, collected_at = CASE WHEN ? = \'collected\' THEN ? ELSE NULL END WHERE id = ?')
    .run(status, status, t, status, status, t, s.id);
  broadcast('sales', { event: 'status', id: s.id, status });
  return { ok: true };
});
route('POST', /^\/api\/sales\/([A-Za-z0-9-]+)\/refund$/, async ({ req, m, sess }) => {
  const b = await readJson(req);
  const reason = String(b.reason || '').trim().slice(0, 200);
  if (!reason) bad('Enter a reason for the refund.');
  const s = saleFull(m[1]);
  if (!s) throw new HttpError(404, 'Not found.');
  if (s.refunded) return { ok: true, already: true };
  let stockChanged = false;
  tx(db, () => {
    db.prepare("UPDATE sales SET refunded = 1, refund_reason = ?, refunded_at = ?, refunded_by = ?, status = CASE WHEN status = 'collected' THEN status ELSE 'collected' END WHERE id = ?")
      .run(reason, nowIso(), sess.staff_name, s.id);
    if (b.restock) stockChanged = applyStock(s.lines, +1);
  });
  broadcast('sales', { event: 'refund', id: s.id });
  if (stockChanged) broadcast('menu');
  return { ok: true };
});

// ---- reports ----
route('GET', /^\/api\/reports\/period$/, ({ url }) => {
  const q = url.searchParams;
  const to = q.get('to') || localDate();
  const from = q.get('from') || to;
  const group = ['day', 'week', 'month'].includes(q.get('group')) ? q.get('group') : 'day';
  return periodReport(from, to, group);
});
route('GET', /^\/api\/reports\/events$/, ({ url }) => {
  const q = url.searchParams;
  return eventsReport(q.get('from') || '2000-01-01', q.get('to') || '2999-12-31');
});

// ---- export ----
function exportRows(from, to) {
  const sales = db.prepare(`SELECT s.*, d.business_date, e.name AS event_name FROM sales s JOIN days d ON d.id = s.day_id
    LEFT JOIN events e ON e.id = d.event_id WHERE d.business_date >= ? AND d.business_date <= ? ORDER BY s.created_at`).all(from, to);
  const c = (v) => (v == null ? null : v / 100);
  const salesHeaders = ['Business date', 'Event', 'Invoice no', 'Order no', 'Offline label', 'Time', 'Taken by', 'Register', 'Customer',
    'Subtotal', 'Discount', 'Discount note', 'Total', 'Tax', 'Payment', 'Cash given', 'Change', 'Status', 'Refunded', 'Refund reason', 'Taken offline', 'Sale id'];
  const salesRows = sales.map((s) => [s.business_date, s.event_name || '', s.invoice_no, s.order_no, s.order_label || '', new Date(s.created_at).toLocaleString(),
    s.staff_name, s.reg_no, s.customer_name || '', c(s.subtotal), c(s.discount_amount), s.discount_note || '', c(s.total), c(s.tax_total),
    s.payment_method, c(s.tendered), c(s.change_given), s.status, s.refunded ? 'yes' : 'no', s.refund_reason || '', s.offline ? 'yes' : 'no', s.id]);
  const lines = db.prepare(`SELECT l.*, s.invoice_no, s.order_no, s.refunded, d.business_date FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    JOIN days d ON d.id = s.day_id WHERE d.business_date >= ? AND d.business_date <= ? ORDER BY s.created_at, l.id`).all(from, to);
  const lineHeaders = ['Business date', 'Invoice no', 'Order no', 'Type', 'Item', 'Category', 'Qty', 'Unit price', 'Add-ons', 'Note', 'Free', 'Line total', 'Tax rate %', 'Refunded'];
  const lineRows = lines.map((l) => [l.business_date, l.invoice_no, l.order_no, l.kind, l.name, l.category || '', l.qty, c(l.unit_price),
    J(l.addons, []).map((a) => a.name).join('; '), l.note || '', l.free ? 'yes' : 'no', c(l.line_total), l.tax_rate, l.refunded ? 'yes' : 'no']);
  const taxMap = new Map();
  for (const s of sales) {
    if (s.refunded) continue;
    for (const t of J(s.taxes, [])) {
      const cur = taxMap.get(t.rate) || { gross: 0, tax: 0, net: 0 };
      cur.gross += t.gross; cur.tax += t.tax; cur.net += t.net;
      taxMap.set(t.rate, cur);
    }
  }
  const taxHeaders = ['Tax rate %', 'Sales incl. tax', 'Tax', 'Sales excl. tax'];
  const taxRows = [...taxMap.entries()].sort((a, b) => b[0] - a[0]).map(([r, t]) => [r, c(t.gross), c(t.tax), c(t.net)]);
  return { salesHeaders, salesRows, lineHeaders, lineRows, taxHeaders, taxRows };
}
route('GET', /^\/api\/export\.(csv|xlsx)$/, ({ url, res, m }) => {
  const q = url.searchParams;
  const to = q.get('to') || localDate();
  const from = q.get('from') || to;
  const what = q.get('what') || 'sales';
  const r = exportRows(from, to);
  const base = `sales_${from}_to_${to}`;
  if (m[1] === 'csv') {
    const csv = what === 'lines' ? toCsv(r.lineHeaders, r.lineRows) : what === 'tax' ? toCsv(r.taxHeaders, r.taxRows) : toCsv(r.salesHeaders, r.salesRows);
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}_${what}.csv"` });
    res.end(csv);
  } else {
    const buf = toXlsx([
      { name: 'Sales', headers: r.salesHeaders, rows: r.salesRows },
      { name: 'Items sold', headers: r.lineHeaders, rows: r.lineRows },
      { name: 'Tax summary', headers: r.taxHeaders, rows: r.taxRows },
    ]);
    res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${base}.xlsx"` });
    res.end(buf);
  }
  return undefined;
}, { raw: true });

// ---- backup / restore ----
route('POST', /^\/api\/backup$/, ({ sess }) => { requireOwner(sess); return backupNow('manual'); });
route('GET', /^\/api\/backups$/, ({ sess }) => {
  requireOwner(sess);
  const s = getSettings();
  return { dir: backupDir(), list: listBackups(), last: J(s.last_backup, null) };
});
route('GET', /^\/api\/backup\/download$/, ({ res, sess }) => {
  requireOwner(sess);
  const tmp = path.join(os.tmpdir(), `bakery-download-${Date.now()}.db`);
  db.prepare('VACUUM INTO ?').run(tmp);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="bakery-${stamp()}.db"` });
  fs.createReadStream(tmp).on('close', () => fs.unlink(tmp, () => {})).pipe(res);
  return undefined;
}, { raw: true });
route('POST', /^\/api\/restore$/, async ({ req, sess }) => {
  requireOwner(sess);
  const b = await readJson(req);
  const match = listBackups().find((x) => x.name === b.name && x.dir === b.dir);
  if (!match) bad('Backup not found.');
  return restoreFrom(path.join(match.dir, match.name));
});
route('POST', /^\/api\/restore-upload$/, async ({ req, sess }) => {
  requireOwner(sess);
  const buf = await readBody(req, 500 * 1024 * 1024);
  const tmp = path.join(os.tmpdir(), `bakery-upload-${Date.now()}.db`);
  fs.writeFileSync(tmp, buf);
  try { return restoreFrom(tmp); } finally { fs.unlink(tmp, () => {}); }
});

// ---- printing on the laptop's printer ----
route('POST', /^\/api\/print$/, async ({ req }) => {
  const b = await readJson(req);
  const buf = Buffer.from(String(b.data || ''), 'base64');
  if (!buf.length) bad('Nothing to print.');
  await printRaw(buf);
  return { ok: true };
});

// ---------- sample menu for first run ----------
function seedSample() {
  const add = db.prepare('INSERT INTO items(name, price, category, barcode, allergens, tax_rate, track_stock, stock, start_stock, low_stock, sort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const t = nowIso();
  const rows = [
    ['Croissant', 350, 'food', '1001', ['gluten', 'milk', 'eggs'], null, 1, 40, 5],
    ['Pain au chocolat', 400, 'food', '1002', ['gluten', 'milk', 'eggs', 'soy'], null, 1, 30, 5],
    ['Sausage roll', 550, 'food', '1003', ['gluten', 'milk'], null, 1, 24, 4],
    ['Ham & cheese toastie', 750, 'food', '1004', ['gluten', 'milk'], null, 0, 0, 5],
    ['Apple pie', 450, 'food', '1005', ['gluten', 'milk', 'eggs'], null, 0, 0, 5],
    ['Sourdough loaf', 800, 'food', '1006', ['gluten'], 0, 1, 12, 2],
    ['Flat white', 450, 'drinks', '2001', ['milk'], null, 0, 0, 5],
    ['Cappuccino', 450, 'drinks', '2002', ['milk'], null, 0, 0, 5],
    ['Long black', 400, 'drinks', '2003', [], null, 0, 0, 5],
    ['Hot chocolate', 480, 'drinks', '2004', ['milk'], null, 0, 0, 5],
    ['Iced coffee', 550, 'drinks', '2005', ['milk'], null, 0, 0, 5],
    ['Bottled water', 300, 'drinks', '2006', [], null, 1, 48, 6],
    ['Cookie', 250, 'extras', '3001', ['gluten', 'milk', 'eggs', 'nuts'], null, 0, 0, 5],
    ['Muffin', 400, 'extras', '3002', ['gluten', 'milk', 'eggs'], null, 0, 0, 5],
  ];
  rows.forEach((r, i) => add.run(r[0], r[1], r[2], r[3], JSON.stringify(r[4]), r[5], r[6], r[7], r[7], r[8], i, t));
  const addon = db.prepare('INSERT INTO addons(name, price, categories, sort) VALUES (?, ?, ?, ?)');
  addon.run('Extra cheese', 100, JSON.stringify(['food']), 1);
  addon.run('Extra sauce', 50, JSON.stringify(['food']), 2);
  addon.run('Large size', 100, JSON.stringify(['drinks']), 3);
  addon.run('Oat milk', 70, JSON.stringify(['drinks']), 4);
  addon.run('Extra shot', 60, JSON.stringify(['drinks']), 5);
  const id = (n) => db.prepare('SELECT id FROM items WHERE name = ?').get(n).id;
  db.prepare('INSERT INTO deals(name, price, item_ids) VALUES (?, ?, ?)').run('Breakfast deal', 700, JSON.stringify([id('Croissant'), id('Flat white')]));
  db.prepare('INSERT INTO deals(name, price, item_ids) VALUES (?, ?, ?)').run('Lunch deal', 1100, JSON.stringify([id('Sausage roll'), id('Iced coffee'), id('Cookie')]));
  db.prepare('INSERT INTO menus(name, item_ids, deal_ids) VALUES (?, ?, ?)').run('Summer market',
    JSON.stringify(['Croissant', 'Sausage roll', 'Iced coffee', 'Bottled water', 'Cookie', 'Muffin', 'Ham & cheese toastie'].map(id)), JSON.stringify([2]));
  db.prepare('INSERT INTO menus(name, item_ids, deal_ids) VALUES (?, ?, ?)').run('Winter menu',
    JSON.stringify(['Croissant', 'Pain au chocolat', 'Sausage roll', 'Apple pie', 'Sourdough loaf', 'Flat white', 'Cappuccino', 'Long black', 'Hot chocolate'].map(id)), JSON.stringify([1]));
  db.prepare('INSERT INTO events(name, location, created_at) VALUES (?, ?, ?)').run('Shop', 'Main street', t);
  db.prepare('INSERT INTO events(name, location, created_at) VALUES (?, ?, ?)').run('Saturday farmers market', 'Town square', t);
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url);
  const r = routes.find((x) => x.method === req.method && x.pattern.test(url.pathname));
  if (!r) return send(res, 404, { error: 'Not found.' });
  try {
    const m = url.pathname.match(r.pattern);
    let sess = null;
    if (!r.open) {
      sess = sessionFrom(req, url);
      if (!sess) return send(res, 401, { error: 'Please enter your PIN.' });
    }
    const out = await r.handler({ req, res, url, m, sess });
    if (!r.raw) send(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message || 'Something went wrong.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const urls = lanAddresses().map((a) => `http://${a}:${PORT}`);
  console.log('');
  console.log('  Bakery till is running.');
  console.log(`  On this laptop:  http://localhost:${PORT}`);
  for (const u of urls) console.log(`  On the phone:    ${u}`);
  console.log(`  Database file:   ${DB_FILE}`);
  console.log('  Keep this window open while you trade. Close it to stop the till.');
  console.log('');
  if (process.argv.includes('--open')) {
    const u = `http://localhost:${PORT}`;
    const cmd = process.platform === 'win32' ? `start "" "${u}"` : process.platform === 'darwin' ? `open "${u}"` : `xdg-open "${u}"`;
    exec(cmd, () => {});
  }
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. The till may already be running: open http://localhost:${PORT}`);
    process.exit(1);
  }
  throw e;
});

function shutdown() {
  try { db.close(); } catch (_) { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
