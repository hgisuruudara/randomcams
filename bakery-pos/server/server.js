'use strict';
// Bakery & cafe till: local server. Run on the laptop; phones open the
// address it prints. Everything is kept in data/bakery.db.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec, execFile, spawn } = require('node:child_process');
const { open, tx, isSqliteFile } = require('./db');
const { toCsv, toXlsx } = require('./export');
const { computeTotals, formatMoney } = require('../public/shared/calc.js');
const V = require('./validate');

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
class HttpError extends Error { constructor(status, msg, field) { super(msg); this.status = status; this.field = field; } }
const bad = (msg) => { throw new HttpError(400, msg); };

function getSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}
function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
}

// Look up a row by id or answer 404.
function mustFind(table, id, label) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw new HttpError(404, `${label} not found.`);
  return row;
}
// Names must be unique (ignoring case) among the rows still in use.
function nameTaken(table, name, exceptId, activeOnly = true) {
  return !!db.prepare(`SELECT 1 FROM ${table} WHERE lower(name) = lower(?) AND id != ?${activeOnly ? ' AND active = 1' : ''}`).get(name, exceptId || 0);
}
function settingList(key, fallback) { return J(getSettings()[key], fallback); }
function queryDate(q, key, fallback) {
  const v = q.get(key);
  return v === null || v === '' ? fallback : V.date(v, key, key === 'from' ? 'Start date' : 'End date');
}
function checkRange(from, to) {
  if (from > to) V.fail('from', 'The start date must be on or before the end date.');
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

// The most a card payment fee can be, in cents.
const CARD_FEE_MAX = 500;
// The card fee on a sale is the fee the payment screen showed, so the receipt matches
// what the card reader took, even if the owner changed the fee meanwhile. Only card
// payments have one. An older copy of the app sends none.
function cardFeeFor(method, input) {
  const fee = input === undefined || input === null ? 0 : V.int(input, 'card_fee', 'Card fee', { min: 0 });
  if (fee > CARD_FEE_MAX) V.fail('card_fee', `The card fee can be at most ${formatMoney(CARD_FEE_MAX, '')}.`);
  if (fee && method !== 'card') V.fail('card_fee', 'The card fee is only for card payments.');
  return fee;
}
function vatOn() {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'vat_on'").get();
  return !!r && r.value === '1';
}
function cleanLines(input, offline) {
  const lines = V.arr(input, 'lines', 'The order', { min: 1, max: 200 });
  return lines.map((l, i) => {
    const f = 'lines';
    const n = `Line ${i + 1}`;
    if (!l || typeof l !== 'object' || Array.isArray(l)) V.fail(f, `${n} is not valid.`);
    const kind = V.oneOf(l.kind, f, `${n} type`, ['item', 'deal']);
    const refId = V.id(l.ref_id, f, `${n} item`);
    const ref = db.prepare(`SELECT * FROM ${kind === 'deal' ? 'deals' : 'items'} WHERE id = ?`).get(refId);
    if (!ref) V.fail(f, `${n}: this ${kind === 'deal' ? 'meal deal' : 'item'} does not exist.`);
    const qty = V.int(l.qty, f, `${n} quantity`, { min: 1, max: 999 });
    const addons = V.arr(l.addons, f, `${n} add-ons`, { max: 20 }).map((a) => {
      if (!a || typeof a !== 'object') V.fail(f, `${n}: an add-on is not valid.`);
      return {
        id: V.id(a.id, f, `${n} add-on`),
        name: V.str(a.name, f, `${n} add-on name`, { required: true, max: 60 }),
        price: V.money(a.price, f, `${n} add-on price`),
      };
    });
    const unit = V.money(l.unit_price, f, `${n} price`);
    const addonSum = addons.reduce((t, a) => t + a.price, 0);
    if (unit < addonSum) V.fail(f, `${n}: the price is lower than its add-ons.`);
    const components = kind === 'deal' ? V.ids(l.components, f, `${n} deal items`, { min: 1, max: 20 }) : [];
    if (!offline) {
      // Live sales must match the menu as it is now.
      if (!ref.active) V.fail(f, `${l.name || ref.name} is no longer on the menu.`);
      if (ref.sold_out) V.fail(f, `${ref.name} is sold out.`);
      const base = unit - addonSum;
      if (base !== ref.price) V.fail(f, `The price of ${ref.name} has changed. Remove it and add it again.`);
      for (const a of addons) {
        const row = db.prepare('SELECT * FROM addons WHERE id = ? AND active = 1').get(a.id);
        if (!row) V.fail(f, `The add-on ${a.name} is no longer available.`);
        if (row.price !== a.price) V.fail(f, `The price of ${a.name} has changed. Remove it and add it again.`);
      }
    }
    return {
      kind,
      ref_id: refId,
      name: V.str(l.name, f, `${n} name`, { required: true, max: 80 }),
      qty,
      unit_price: unit,
      addons,
      note: V.str(l.note, f, `${n} note`, { max: 120 }),
      free: V.bool(l.free, f, `${n} free`),
      tax_rate: vatOn() ? V.num(l.tax_rate, f, `${n} tax rate`, { min: 0, max: 100 }) : 0, // no VAT unless turned on
      components,
      category: V.str(l.category, f, `${n} category`, { max: 30 }),
    };
  });
}

// Live sales may not sell more than the counted stock.
function checkStock(lines) {
  const counts = new Map();
  for (const l of lines) {
    if (l.kind === 'item') counts.set(l.ref_id, (counts.get(l.ref_id) || 0) + l.qty);
    else for (const c of l.components) counts.set(c, (counts.get(c) || 0) + l.qty);
  }
  for (const [itemId, n] of counts) {
    const it = db.prepare('SELECT name, track_stock, stock, sold_out FROM items WHERE id = ?').get(itemId);
    if (!it) V.fail('lines', 'An item in this order no longer exists.');
    if (it.sold_out) V.fail('lines', `${it.name} is sold out.`);
    if (it.track_stock && it.stock < n) V.fail('lines', `Only ${Math.max(0, it.stock)} ${it.name} left in stock.`);
  }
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
  if (!body || typeof body !== 'object') V.fail('sale', 'The sale is empty.');
  const id = V.str(body.id, 'id', 'Sale id', { required: true, min: 8, max: 64, pattern: /^[A-Za-z0-9-]+$/ });
  const existing = db.prepare('SELECT id FROM sales WHERE id = ?').get(id);
  if (existing) return { sale: saleFull(id), duplicate: true };

  const offline = V.bool(body.offline, 'offline', 'Offline');
  const lines = cleanLines(body.lines, offline);
  if (!offline) checkStock(lines);
  const method = V.oneOf(body.payment_method, 'payment_method', 'Payment method', METHODS);
  const subtotal = computeTotals(lines, null).subtotal;
  let discount = null;
  if (body.discount !== undefined && body.discount !== null) {
    const d = body.discount;
    if (typeof d !== 'object') V.fail('discount', 'The discount is not valid.');
    const type = V.oneOf(d.type, 'discount', 'Discount type', ['amount', 'percent']);
    const value = type === 'percent'
      ? V.num(d.value, 'discount', 'Discount percent', { min: 0.01, max: 100 })
      : V.money(d.value, 'discount', 'Discount amount', { min: 1, max: subtotal });
    discount = { type, value, note: V.str(d.note, 'discount', 'Discount note', { max: 120 }) };
  }
  const cardFee = cardFeeFor(method, body.card_fee);
  const totals = computeTotals(lines, discount, cardFee);
  let tendered = null;
  if (method === 'cash' && body.tendered !== undefined && body.tendered !== null) {
    tendered = V.money(body.tendered, 'tendered', 'Cash received');
    if (tendered < totals.total) V.fail('tendered', 'The cash received is less than the total.');
  }
  const change = tendered != null ? tendered - totals.total : null;
  const customer = V.str(body.customer_name, 'customer_name', 'Customer name', { max: 40 });
  const label = offline ? V.str(body.order_label, 'order_label', 'Offline order number', { max: 5, pattern: /^[A-Z][0-9]{1,4}$/ }) || null : null;
  const dayIdIn = V.id(body.day_id, 'day_id', 'Day', { required: false });

  let createdAt = nowIso();
  if (offline && body.created_at) {
    const t = Date.parse(body.created_at);
    if (Number.isFinite(t) && Math.abs(Date.now() - t) < 3 * 86400000) createdAt = new Date(t).toISOString();
  }

  let stockChanged = false;
  const saleId = tx(db, () => {
    let day = dayIdIn ? db.prepare('SELECT * FROM days WHERE id = ?').get(dayIdIn) || null : null;
    if (!day || (day.closed_at && !offline)) day = ensureDay(sess.staff_name);

    // Order numbers come only from the server, so they are unique per day.
    // Sales taken offline keep the short label the customer was given (e.g. B3).
    const orderNo = day.next_order_no;
    db.prepare('UPDATE days SET next_order_no = next_order_no + 1 WHERE id = ?').run(day.id);
    const invoiceNo = (db.prepare('SELECT COALESCE(MAX(invoice_no), 0) AS m FROM sales').get().m) + 1;

    db.prepare(`INSERT INTO sales (id, invoice_no, day_id, order_no, order_label, created_at, staff_name, device_id, reg_no,
      customer_name, subtotal, discount_type, discount_value, discount_amount, discount_note, total, tax_total, taxes,
      payment_method, tendered, change_given, status, offline, card_fee)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(
      id, invoiceNo, day.id, orderNo, label, createdAt, sess.staff_name, sess.device_id, sess.reg_no,
      customer || null,
      totals.subtotal, discount ? discount.type : null, discount ? discount.value : null,
      totals.discountAmount, discount ? discount.note : null, totals.total, totals.taxTotal,
      JSON.stringify(totals.taxes), method, tendered, change, offline ? 1 : 0, totals.fee);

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
// Sales are stored with a UTC time (ISO). The shop counts days in local time,
// so a date range runs from local midnight at the start of `from` to local
// midnight after `to`.
function localMidnight(dateStr, addDays = 0) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(2000, 0, 1);
  t.setFullYear(y, m - 1, d + addDays);
  t.setHours(0, 0, 0, 0);
  return t.toISOString();
}
function localRange(from, to) {
  return [localMidnight(from), localMidnight(to, 1)];
}
function saleDate(iso) {
  return localDate(new Date(iso));
}
// Which sales a summary covers. A day report covers the sales of one selling day.
// Reports by date cover the sales made between two dates, whichever selling day
// they went into: a day that was left open for a week still shows each sale on
// the date it was made.
function daysScope(dayIds) {
  const ph = dayIds.map(() => '?').join(',');
  return {
    none: !dayIds.length,
    sales: (a = '') => ({ sql: `${a}day_id IN (${ph})`, args: dayIds }),
    costs: { sql: `day_id IN (${ph})`, args: dayIds },
  };
}
function datesScope(from, to, eventId) {
  const [start, end] = localRange(from, to);
  // eventId: undefined for every event, null for sales with no event.
  const ev = eventId === undefined ? '' : ' AND day_id IN (SELECT id FROM days WHERE event_id IS ?)';
  const evArgs = eventId === undefined ? [] : [eventId];
  return {
    none: false,
    sales: (a = '') => ({ sql: `${a}created_at >= ? AND ${a}created_at < ?` + ev.replace('day_id', `${a}day_id`), args: [start, end, ...evArgs] }),
    // Costs from older tills may have no time: those go by their selling day's date.
    costs: {
      sql: `(CASE WHEN created_at IS NOT NULL THEN created_at >= ? AND created_at < ?
        ELSE day_id IN (SELECT id FROM days WHERE business_date >= ? AND business_date <= ?) END)` + ev,
      args: [start, end, from, to, ...evArgs],
    },
  };
}
function summarize(scope) {
  const empty = {
    orders: 0, total: 0, by_method: { cash: 0, card: 0, mobile: 0 }, count_by_method: { cash: 0, card: 0, mobile: 0 },
    refunds: 0, refund_total: 0, refund_by_method: { cash: 0, card: 0, mobile: 0 }, discounts: 0, tax_total: 0,
    taxes: [], best: [], average: 0, costs: 0, card_fees: 0, card_fee_count: 0,
  };
  if (scope.none) return empty;
  const w = scope.sales();
  const sales = db.prepare(`SELECT id, total, payment_method, refunded, discount_amount, tax_total, taxes, card_fee FROM sales WHERE ${w.sql}`).all(...w.args);
  const r = empty;
  const taxMap = new Map();
  for (const s of sales) {
    if (s.refunded) {
      r.refunds += 1; r.refund_total += s.total;
      r.refund_by_method[s.payment_method] = (r.refund_by_method[s.payment_method] || 0) + s.total;
      continue;
    }
    r.orders += 1; r.total += s.total; r.discounts += s.discount_amount; r.tax_total += s.tax_total;
    if (s.card_fee) { r.card_fees += s.card_fee; r.card_fee_count += 1; }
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
  const ws = scope.sales('s.');
  r.best = db.prepare(`SELECT l.kind, l.ref_id, l.name, SUM(l.qty) AS qty, SUM(l.line_total) AS amount
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    WHERE ${ws.sql} AND s.refunded = 0
    GROUP BY l.kind, l.name ORDER BY qty DESC, amount DESC LIMIT 15`).all(...ws.args);
  r.costs = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS c FROM costs WHERE ${scope.costs.sql}`).get(...scope.costs.args).c;
  return r;
}
function expectedCash(day) {
  const cash = db.prepare("SELECT COALESCE(SUM(total), 0) AS t FROM sales WHERE day_id = ? AND payment_method = 'cash' AND refunded = 0").get(day.id).t;
  return day.opening_float + cash;
}
function dayReport(day) {
  if (!day) return null;
  const ev = day.event_id ? db.prepare('SELECT * FROM events WHERE id = ?').get(day.event_id) : null;
  const span = db.prepare('SELECT MIN(created_at) AS first, MAX(created_at) AS last FROM sales WHERE day_id = ?').get(day.id);
  return {
    day: { ...day, leftovers: J(day.leftovers, null) },
    event: ev || null,
    summary: summarize(daysScope([day.id])),
    expected_cash: expectedCash(day),
    costs: db.prepare('SELECT * FROM costs WHERE day_id = ? ORDER BY id').all(day.id),
    // The local dates of the first and last sale, so the screens can say when
    // a day was left open past its date.
    first_sale_date: span.first ? saleDate(span.first) : null,
    last_sale_date: span.last ? saleDate(span.last) : null,
  };
}
function weekKey(dateStr) {
  // ISO week: Monday start
  const d = new Date(dateStr + 'T12:00:00');
  const day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day);
  return localDate(d);
}
// Costs in a date range with the local date each one counts on.
function costsInRange(scope) {
  return db.prepare(`SELECT c.amount, c.created_at, d.business_date, d.event_id FROM costs c JOIN days d ON d.id = c.day_id
    WHERE ${scope.costs.sql.replace(/\b(created_at|day_id)\b/g, 'c.$1')}`).all(...scope.costs.args)
    .map((c) => ({ ...c, date: c.created_at ? saleDate(c.created_at) : c.business_date }));
}
function periodReport(from, to, group) {
  const scope = datesScope(from, to);
  const keyOf = (date) => (group === 'month' ? date.slice(0, 7) : group === 'week' ? weekKey(date) : date);
  const buckets = new Map();
  const bucket = (key) => {
    if (!buckets.has(key)) buckets.set(key, { period: key, dates: new Set(), orders: 0, total: 0, cash: 0, card: 0, mobile: 0, refunds: 0, tax: 0, costs: 0 });
    return buckets.get(key);
  };
  const w = scope.sales();
  for (const s of db.prepare(`SELECT created_at, total, payment_method, refunded, tax_total FROM sales WHERE ${w.sql}`).all(...w.args)) {
    const date = saleDate(s.created_at);
    const b = bucket(keyOf(date));
    b.dates.add(date);
    if (s.refunded) { b.refunds += s.total; continue; }
    b.orders += 1; b.total += s.total; b.tax += s.tax_total;
    b[s.payment_method] = (b[s.payment_method] || 0) + s.total;
  }
  for (const c of costsInRange(scope)) bucket(keyOf(c.date)).costs += c.amount;
  // days: the number of dates in the period with at least one sale.
  const rows = [...buckets.values()].sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
    .map(({ dates, ...r }) => ({ ...r, days: dates.size }));
  return { from, to, group, rows, summary: summarize(scope) };
}
function eventsReport(from, to) {
  const all = datesScope(from, to);
  const w = all.sales('s.');
  const evs = new Map();
  const entry = (eid) => { if (!evs.has(eid)) evs.set(eid, new Set()); return evs.get(eid); };
  for (const s of db.prepare(`SELECT s.created_at, d.event_id FROM sales s JOIN days d ON d.id = s.day_id WHERE ${w.sql}`).all(...w.args)) {
    entry(s.event_id || 0).add(saleDate(s.created_at));
  }
  for (const c of costsInRange(all)) entry(c.event_id || 0);
  return [...evs.entries()].map(([eid, dates]) => {
    const ev = eid ? db.prepare('SELECT * FROM events WHERE id = ?').get(eid) : null;
    const s = summarize(datesScope(from, to, eid || null));
    const takingsExTax = s.total - s.tax_total;
    return {
      event_id: eid || null, name: ev ? ev.name : 'No event', location: ev ? ev.location : '',
      days: dates.size, orders: s.orders, total: s.total, tax: s.tax_total, costs: s.costs,
      profit: takingsExTax - s.costs, average_per_day: dates.size ? Math.round(s.total / dates.size) : 0,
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
// A backup name not used yet in dir: two backups in the same second (a backup, then a
// reset or restore right after it) get -2, -3 and so on instead of failing.
function freeName(dir, base) {
  let name = `${base}.db`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${base}-${i}.db`;
  return name;
}
function backupNow(reason) {
  const base = `bakery-${stamp()}-${reason}`;
  let dir = backupDir();
  let warning = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    warning = `Could not use backup folder ${dir} (${e.code || e.message}). Saved to the local backups folder instead.`;
    dir = path.join(DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
  }
  let file = path.join(dir, freeName(dir, base));
  try {
    db.prepare('VACUUM INTO ?').run(file);
  } catch (e) {
    if (dir === path.join(DATA_DIR, 'backups')) throw e;
    warning = `Could not write to ${dir} (${e.code || e.message}). Saved to the local backups folder instead.`;
    dir = path.join(DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, freeName(dir, base));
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
const RAWPRINT = path.join(__dirname, 'rawprint.ps1');
// Names of the printers installed in Windows (empty on other systems).
function listPrinters() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', RAWPRINT, '-List'],
      { timeout: 30000, windowsHide: true }, (err, out) => {
        if (err) { console.error('Could not list printers:', err.message); return resolve([]); }
        resolve(String(out).split(/\r?\n/).map((x) => x.trim()).filter(Boolean));
      });
  });
}
function printRaw(buf) {
  const target = (getSettings().printer_target || '').trim();
  if (!target) bad('No printer is chosen on the laptop yet. The owner chooses it in Settings, Printer on the laptop.');
  return new Promise((resolve, reject) => {
    if (target.startsWith('printer:')) {
      // A printer installed in Windows, by name: the bytes go to it as RAW data, so the
      // driver's paper size, margins and scaling play no part.
      const name = target.slice(8).trim();
      if (process.platform !== 'win32') return reject(new HttpError(400, 'Printing to a Windows printer by name only works when the till runs on Windows.'));
      const tmp = path.join(os.tmpdir(), `receipt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.bin`);
      fs.writeFileSync(tmp, buf);
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', RAWPRINT, '-Printer', name, '-File', tmp],
        { timeout: 60000, windowsHide: true }, (err, _out, stderr) => {
          fs.unlink(tmp, () => {});
          if (err) reject(new HttpError(500, `Could not print on ${name}: ` + (String(stderr || '').trim() || err.message).slice(0, 200)));
          else resolve();
        });
      return;
    }
    if (target.startsWith('cmd:')) {
      const tmp = path.join(os.tmpdir(), `receipt-${Date.now()}.bin`);
      fs.writeFileSync(tmp, buf);
      const cmd = target.slice(4).trim().split('{file}').join(`"${tmp}"`);
      exec(cmd, { timeout: 60000, windowsHide: true }, (err, _out, stderr) => {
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
// People sign up with a username and password. Signing in with the password
// trusts the device; after that the person can unlock it with their PIN.
const PIN_IDLE_MS = 12 * 3600 * 1000;        // PIN sessions end after 12 hours unused
const PASSWORD_IDLE_MS = 30 * 86400 * 1000;  // password sessions end after 30 days unused
const SESSION_MAX_MS = 90 * 86400 * 1000;    // and every session after 90 days
const ACCOUNT_LOCK_AFTER = 5;
const ACCOUNT_LOCK_MS = 15 * 60 * 1000;

// Simple per-IP limiter: `max` failures within `windowMs` blocks for `windowMs`.
const limits = new Map();
function limiter(kind, max, windowMs) {
  return {
    check(ip) {
      const f = limits.get(kind + ip);
      if (f && f.until > Date.now()) {
        throw new HttpError(429, `Too many failed tries. Try again in ${Math.ceil((f.until - Date.now()) / 1000)} seconds.`);
      }
    },
    fail(ip) {
      const now = Date.now();
      let f = limits.get(kind + ip);
      if (!f || now - f.start > windowMs) f = { n: 0, start: now, until: 0 };
      f.n += 1;
      if (f.n >= max) { f.until = now + windowMs; f.n = 0; f.start = now; }
      limits.set(kind + ip, f);
    },
    ok(ip) { limits.delete(kind + ip); },
  };
}
const pinLimit = limiter('pin', 5, 30 * 1000);
const passwordLimit = limiter('pw', 20, 15 * 60 * 1000);
const signupLimit = limiter('signup', 10, 15 * 60 * 1000);
const clientIp = (req) => req.socket.remoteAddress || '';

function newRecoveryCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += abc[bytes[i] % abc.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function newJoinCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function accountLocked(st) {
  return st.locked_until && Date.parse(st.locked_until) > Date.now();
}
function noteFailedLogin(st) {
  const n = st.failed_logins + 1;
  const lock = n >= ACCOUNT_LOCK_AFTER ? new Date(Date.now() + ACCOUNT_LOCK_MS).toISOString() : null;
  db.prepare('UPDATE staff SET failed_logins = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : n, lock, st.id);
}

function cleanDevice(b) {
  const deviceId = V.str(b.device_id, 'device_id', 'Device', { required: true, min: 8, max: 64, pattern: /^[A-Za-z0-9-]+$/ });
  const deviceName = V.str(b.device_name, 'device_name', 'Device name', { max: 40 });
  return { deviceId, deviceName };
}
function registerDevice(deviceId, deviceName, trustBy) {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
  if (!d) {
    const reg = db.prepare('SELECT COALESCE(MAX(reg_no), 0) + 1 AS r FROM devices').get().r;
    db.prepare('INSERT INTO devices(id, name, reg_no, last_seen, trusted, trusted_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(deviceId, deviceName || `Till ${reg}`, reg, nowIso(), trustBy ? 1 : 0, trustBy || null);
  } else if (trustBy) {
    db.prepare('UPDATE devices SET name = ?, last_seen = ?, trusted = 1, trusted_by = ? WHERE id = ?').run(deviceName || d.name, nowIso(), trustBy, deviceId);
  } else {
    db.prepare('UPDATE devices SET name = ?, last_seen = ? WHERE id = ?').run(deviceName || d.name, nowIso(), deviceId);
  }
}
function startSession(st, deviceId, kind, ip) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token, staff_id, device_id, created_at, last_seen, kind, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(token, st.id, deviceId, nowIso(), nowIso(), kind, ip);
  db.prepare('UPDATE staff SET failed_logins = 0, locked_until = NULL, last_login = ? WHERE id = ?').run(nowIso(), st.id);
  return { token, device_id: deviceId, name: st.name, role: st.role };
}

function sessionFrom(req, url) {
  const token = req.headers['x-token'] || url.searchParams.get('token');
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const s = db.prepare(`SELECT s.token, s.device_id, s.kind, s.created_at, s.last_seen, st.id AS staff_id, st.name AS staff_name,
    st.username, st.role, st.active, st.pending, d.reg_no, d.name AS device_name, d.trusted
    FROM sessions s JOIN staff st ON st.id = s.staff_id LEFT JOIN devices d ON d.id = s.device_id WHERE s.token = ?`).get(token);
  if (!s || !s.active || s.pending) return null;
  const now = Date.now();
  const idle = s.kind === 'password' ? PASSWORD_IDLE_MS : PIN_IDLE_MS;
  if (now - Date.parse(s.last_seen) > idle || now - Date.parse(s.created_at) > SESSION_MAX_MS || !s.trusted) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  // Refresh at most once a minute to keep writes low.
  if (now - Date.parse(s.last_seen) > 60000) {
    db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?').run(nowIso(), token);
    db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(nowIso(), s.device_id);
  }
  return s;
}
function requireOwner(sess) { if (sess.role !== 'owner') throw new HttpError(403, 'Only an owner can do this.'); }
function endSessions(staffId, exceptToken) {
  db.prepare('DELETE FROM sessions WHERE staff_id = ? AND token != ?').run(staffId, exceptToken || '');
}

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
  let v;
  try { v = JSON.parse(b.toString('utf8')); } catch (_) { bad('The data sent was not valid.'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad('The data sent was not valid.');
  return v;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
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

route('GET', /^\/api\/status$/, ({ url }) => {
  const s = getSettings();
  const deviceId = url.searchParams.get('device') || '';
  const d = /^[A-Za-z0-9-]{8,64}$/.test(deviceId) ? db.prepare('SELECT trusted FROM devices WHERE id = ?').get(deviceId) : null;
  return {
    setup_done: db.prepare('SELECT count(*) AS n FROM staff').get().n > 0,
    shop_name: s.shop_name,
    device_trusted: !!(d && d.trusted),
    version: 2,
  };
}, { open: true });

// Sign up. The first person creates the shop and becomes its owner.
// Everyone after that needs the shop's join code, and the owner approves them.
route('POST', /^\/api\/signup$/, async ({ req }) => {
  const ip = clientIp(req);
  signupLimit.check(ip);
  const b = await readJson(req);
  const first = db.prepare('SELECT count(*) AS n FROM staff').get().n === 0;
  const shop = first ? V.str(b.shop_name, 'shop_name', 'Shop name', { required: true, max: 60 }) : null;
  if (!first) {
    const code = V.str(b.join_code, 'join_code', 'Join code', { required: true, max: 10 });
    const real = getSettings().join_code;
    if (!real || !crypto.timingSafeEqual(Buffer.from(code.padEnd(10)), Buffer.from(String(real).padEnd(10)))) {
      signupLimit.fail(ip);
      V.fail('join_code', 'That join code is not right. Ask the owner for the code in Settings.');
    }
  }
  const name = V.str(b.name, 'name', 'Your name', { required: true, max: 30 });
  if (nameTaken('staff', name, 0, false)) V.fail('name', 'Someone already has that name. Add your last initial.');
  const username = V.username(b.username);
  if (db.prepare('SELECT 1 FROM staff WHERE username = ?').get(username)) V.fail('username', 'That username is taken.');
  const email = V.email(b.email, 'email', 'Email');
  const password = V.password(b.password, 'password', 'Password', { name: username });
  if (b.password_confirm !== undefined && b.password_confirm !== b.password) V.fail('password_confirm', 'The two passwords do not match.');
  const pin = V.pin(b.pin);
  if (db.prepare('SELECT pin_hash FROM staff').all().some((s) => checkPin(pin, s.pin_hash))) V.fail('pin', 'Someone already uses that PIN. Pick another.');
  const sample = first && V.bool(b.sample, 'sample', 'Sample menu');
  const { deviceId, deviceName } = cleanDevice(b);
  const recovery = newRecoveryCode();

  const st = tx(db, () => {
    if (first && db.prepare('SELECT count(*) AS n FROM staff').get().n > 0) throw new HttpError(409, 'The shop was just set up. Sign in instead.');
    if (first) {
      setSetting('shop_name', shop);
      setSetting('join_code', newJoinCode());
    }
    const id = Number(db.prepare(`INSERT INTO staff(name, username, email, password_hash, recovery_hash, pin_hash, role, pending, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(name, username, email || null, hashPin(password), hashPin(normCode(recovery)), hashPin(pin),
      first ? 'owner' : 'staff', first ? 0 : 1, nowIso()).lastInsertRowid);
    if (first) {
      if (sample) seedSample();
      registerDevice(deviceId, deviceName, username);
    }
    return db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  });
  signupLimit.ok(ip);
  if (!first) {
    broadcast('staff');
    return { pending: true, recovery_code: recovery };
  }
  return { ...startSession(st, deviceId, 'password', ip), recovery_code: recovery };
}, { open: true });

// Sign in with username and password. This also trusts the device.
route('POST', /^\/api\/login$/, async ({ req }) => {
  const ip = clientIp(req);
  passwordLimit.check(ip);
  const b = await readJson(req);
  const username = V.str(b.username, 'username', 'Username', { required: true, max: 120 }).toLowerCase();
  const password = typeof b.password === 'string' ? b.password : '';
  if (!password) V.fail('password', 'Password is required.');
  if (password.length > 128) V.fail('password', 'Wrong username or password.');
  const { deviceId, deviceName } = cleanDevice(b);
  const st = db.prepare('SELECT * FROM staff WHERE username = ? OR (email IS NOT NULL AND lower(email) = ?)').get(username, username);
  if (st && accountLocked(st)) {
    throw new HttpError(429, `This account is locked after too many wrong passwords. Try again in ${Math.ceil((Date.parse(st.locked_until) - Date.now()) / 60000)} minutes, or use your recovery code.`);
  }
  // Check a hash even when the user does not exist, so timing does not reveal usernames.
  const ok = st && st.password_hash ? checkPin(password, st.password_hash) : (checkPin(password, hashPin('x')), false);
  if (!ok) {
    passwordLimit.fail(ip);
    if (st) noteFailedLogin(st);
    throw new HttpError(401, 'Wrong username or password.', 'password');
  }
  if (st.pending) throw new HttpError(403, 'Your account is waiting for the owner to approve it.');
  if (!st.active) throw new HttpError(403, 'Your account is switched off. Ask the owner.');
  passwordLimit.ok(ip);
  tx(db, () => registerDevice(deviceId, deviceName, st.username));
  return startSession(st, deviceId, 'password', ip);
}, { open: true });

// Quick unlock with a PIN, only on a device someone has signed in on with a password.
route('POST', /^\/api\/login\/pin$/, async ({ req }) => {
  const ip = clientIp(req);
  pinLimit.check(ip);
  const b = await readJson(req);
  const { deviceId, deviceName } = cleanDevice(b);
  const d = db.prepare('SELECT trusted FROM devices WHERE id = ?').get(deviceId);
  if (!d || !d.trusted) throw new HttpError(403, 'This device is not set up yet. Sign in with your username and password first.', 'device');
  const pin = String(b.pin || '');
  if (!/^\d{4,8}$/.test(pin)) V.fail('pin', 'The PIN must be 4 to 8 digits.');
  const st = db.prepare('SELECT * FROM staff WHERE active = 1 AND pending = 0').all().find((s) => checkPin(pin, s.pin_hash));
  if (!st) {
    pinLimit.fail(ip);
    throw new HttpError(401, 'Wrong PIN.', 'pin');
  }
  pinLimit.ok(ip);
  tx(db, () => registerDevice(deviceId, deviceName, null));
  return startSession(st, deviceId, 'pin', ip);
}, { open: true });

// Forgot password: the recovery code from sign-up sets a new password.
route('POST', /^\/api\/forgot$/, async ({ req }) => {
  const ip = clientIp(req);
  passwordLimit.check(ip);
  const b = await readJson(req);
  const username = V.str(b.username, 'username', 'Username', { required: true, max: 120 }).toLowerCase();
  const code = V.str(b.recovery_code, 'recovery_code', 'Recovery code', { required: true, max: 20 });
  const st = db.prepare('SELECT * FROM staff WHERE username = ?').get(username);
  const ok = st && st.recovery_hash ? checkPin(normCode(code), st.recovery_hash) : (checkPin('x', hashPin('y')), false);
  if (!ok) {
    passwordLimit.fail(ip);
    throw new HttpError(401, 'That username and recovery code do not match.', 'recovery_code');
  }
  const password = V.password(b.new_password, 'new_password', 'New password', { name: st.username });
  const recovery = newRecoveryCode();
  db.prepare('UPDATE staff SET password_hash = ?, recovery_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?')
    .run(hashPin(password), hashPin(normCode(recovery)), st.id);
  endSessions(st.id);
  passwordLimit.ok(ip);
  return { ok: true, recovery_code: recovery };
}, { open: true });

route('POST', /^\/api\/logout$/, ({ sess }) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(sess.token);
  return { ok: true };
});

// ---- my account ----
function needPassword(sess, b) {
  const st = db.prepare('SELECT * FROM staff WHERE id = ?').get(sess.staff_id);
  if (!st.password_hash) return st; // older accounts set their first password without one
  const pw = typeof b.current_password === 'string' ? b.current_password : '';
  if (!pw) V.fail('current_password', 'Enter your current password.');
  if (accountLocked(st)) throw new HttpError(429, 'Too many wrong passwords. Try again later.');
  if (!checkPin(pw, st.password_hash)) { noteFailedLogin(st); V.fail('current_password', 'Your current password is wrong.'); }
  return st;
}
route('GET', /^\/api\/account$/, ({ sess }) => {
  const st = db.prepare('SELECT * FROM staff WHERE id = ?').get(sess.staff_id);
  return {
    name: st.name, username: st.username, email: st.email, role: st.role,
    has_password: !!st.password_hash, has_recovery: !!st.recovery_hash, last_login: st.last_login,
    signed_in_with: sess.kind,
  };
});
route('PUT', /^\/api\/account$/, async ({ req, sess }) => {
  const b = await readJson(req);
  const st = needPassword(sess, b);
  const username = b.username === undefined ? st.username : V.username(b.username);
  if (!username) V.fail('username', 'Username is required.');
  if (db.prepare('SELECT 1 FROM staff WHERE username = ? AND id != ?').get(username, st.id)) V.fail('username', 'That username is taken.');
  const email = b.email === undefined ? st.email : V.email(b.email, 'email', 'Email') || null;
  if (email && db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?) AND id != ?').get(email, st.id)) V.fail('email', 'Another account uses that email.');
  const name = b.name === undefined ? st.name : V.str(b.name, 'name', 'Name', { required: true, max: 30 });
  if (nameTaken('staff', name, st.id, false)) V.fail('name', 'Someone already has that name.');
  db.prepare('UPDATE staff SET username = ?, email = ?, name = ? WHERE id = ?').run(username, email, name, st.id);
  return { ok: true };
});
route('POST', /^\/api\/account\/password$/, async ({ req, sess }) => {
  const b = await readJson(req);
  const st = needPassword(sess, b);
  if (!st.username) V.fail('username', 'Choose a username first.');
  const password = V.password(b.new_password, 'new_password', 'New password', { name: st.username });
  if (st.password_hash && checkPin(password, st.password_hash)) V.fail('new_password', 'The new password must be different from the old one.');
  const out = { ok: true };
  if (!st.recovery_hash) {
    out.recovery_code = newRecoveryCode();
    db.prepare('UPDATE staff SET recovery_hash = ? WHERE id = ?').run(hashPin(normCode(out.recovery_code)), st.id);
  }
  db.prepare('UPDATE staff SET password_hash = ? WHERE id = ?').run(hashPin(password), st.id);
  endSessions(st.id, sess.token); // sign out everywhere else
  return out;
});
route('POST', /^\/api\/account\/pin$/, async ({ req, sess }) => {
  const b = await readJson(req);
  const st = needPassword(sess, b);
  const pin = V.pin(b.pin);
  if (db.prepare('SELECT pin_hash FROM staff WHERE id != ?').all(st.id).some((s) => checkPin(pin, s.pin_hash))) V.fail('pin', 'Someone already uses that PIN. Pick another.');
  db.prepare('UPDATE staff SET pin_hash = ? WHERE id = ?').run(hashPin(pin), st.id);
  return { ok: true };
});
route('POST', /^\/api\/account\/recovery$/, async ({ req, sess }) => {
  const b = await readJson(req);
  const st = needPassword(sess, b);
  const code = newRecoveryCode();
  db.prepare('UPDATE staff SET recovery_hash = ? WHERE id = ?').run(hashPin(normCode(code)), st.id);
  return { recovery_code: code };
});

// ---- devices and join code (owner) ----
route('GET', /^\/api\/devices$/, ({ sess }) => {
  requireOwner(sess);
  return db.prepare('SELECT id, name, reg_no, last_seen, trusted, trusted_by FROM devices ORDER BY reg_no').all()
    .map((d) => ({ ...d, trusted: !!d.trusted, this_device: d.id === sess.device_id }));
});
route('POST', /^\/api\/devices\/([A-Za-z0-9-]{8,64})\/untrust$/, ({ sess, m }) => {
  requireOwner(sess);
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(m[1]);
  if (!d) throw new HttpError(404, 'Device not found.');
  if (d.id === sess.device_id) V.fail('device', 'You cannot remove the device you are using.');
  db.prepare('UPDATE devices SET trusted = 0 WHERE id = ?').run(d.id);
  db.prepare('DELETE FROM sessions WHERE device_id = ?').run(d.id);
  return { ok: true };
});
route('POST', /^\/api\/join-code$/, ({ sess }) => {
  requireOwner(sess);
  const code = newJoinCode();
  setSetting('join_code', code);
  return { join_code: code };
});

// The till runs the server code it loaded when it started, but sends the screens
// fresh from disk. After new files are copied in, the two can differ until the
// till restarts, so the app asks for a restart when this code changed on disk.
const CODE_FILES = ['server/server.js', 'server/db.js', 'server/validate.js', 'server/export.js', 'public/shared/calc.js'].map((f) => path.join(ROOT, f));
function codeStamp() {
  const h = crypto.createHash('sha1');
  for (const f of CODE_FILES) {
    try { h.update(fs.readFileSync(f)); } catch (_) { h.update('missing ' + f); }
  }
  return h.digest('hex');
}
const CODE_AT_START = codeStamp();
const STARTED_AT = nowIso();
let codeCheck = { at: 0, changed: false };
function codeChanged() {
  if (Date.now() - codeCheck.at > 5000) codeCheck = { at: Date.now(), changed: codeStamp() !== CODE_AT_START };
  return codeCheck.changed;
}

function bootstrap(sess) {
  const s = { ...getSettings() };
  if (sess.role !== 'owner') delete s.join_code;
  return {
    me: { name: sess.staff_name, role: sess.role, staff_id: sess.staff_id, username: sess.username, signed_in_with: sess.kind },
    device: { id: sess.device_id, reg_no: sess.reg_no, name: sess.device_name },
    settings: s,
    items: db.prepare(`SELECT ${ITEM_COLS} FROM items ORDER BY sort, name`).all().map(itemRow),
    addons: db.prepare('SELECT * FROM addons ORDER BY sort, name').all().map((a) => ({ ...a, active: !!a.active, categories: J(a.categories, []) })),
    deals: db.prepare('SELECT * FROM deals ORDER BY name').all().map((d) => ({ ...d, active: !!d.active, sold_out: !!d.sold_out, item_ids: J(d.item_ids, []) })),
    menus: db.prepare('SELECT * FROM menus ORDER BY name').all().map((m) => ({ ...m, item_ids: J(m.item_ids, []), deal_ids: J(m.deal_ids, []) })),
    events: db.prepare('SELECT * FROM events ORDER BY active DESC, name').all(),
    day: currentDay(),
    lan: lanAddresses().map((a) => `http://${a}:${PORT}`),
    laptop: { windows: process.platform === 'win32' },
    server: { started_at: STARTED_AT, code_changed: codeChanged(), restart_error: restartError },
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
function listSetting(v, field, label, max) {
  let list = v;
  if (typeof v === 'string') { try { list = JSON.parse(v); } catch (_) { V.fail(field, `${label} is not valid.`); } }
  list = V.strList(list, field, label, { max, itemMax: 20 });
  if (!list.length) V.fail(field, `${label} needs at least one entry.`);
  return JSON.stringify(list);
}
const SETTING_RULES = {
  shop_name: (v) => V.str(v, 'shop_name', 'Shop name', { required: true, max: 60 }),
  shop_address: (v) => V.str(v, 'shop_address', 'Address', { max: 120 }),
  shop_phone: (v) => V.str(v, 'shop_phone', 'Phone', { max: 20, pattern: /^[0-9+()\-\s]+$/, patternMsg: 'Phone can only use digits, spaces, +, - and brackets.' }),
  shop_email: (v) => V.email(v, 'shop_email', 'Email'),
  tax_id_label: (v) => V.str(v, 'tax_id_label', 'Tax number label', { max: 20 }),
  tax_id: (v) => V.str(v, 'tax_id', 'Tax number', { max: 30, pattern: /^[A-Za-z0-9 \-]+$/, patternMsg: 'Tax number can only use letters, digits, spaces and dashes.' }),
  tax_name: (v) => V.str(v, 'tax_name', 'Tax name', { required: true, max: 10 }),
  default_tax_rate: (v) => String(V.num(v, 'default_tax_rate', 'Default tax rate', { min: 0, max: 100 })),
  currency: (v) => V.str(v, 'currency', 'Currency sign', { required: true, max: 4 }),
  receipt_footer: (v) => V.str(v, 'receipt_footer', 'Receipt message', { max: 120 }),
  total_label: (v) => V.str(v, 'total_label', 'Total line', { required: true, max: 30 }),
  categories: (v) => listSetting(v, 'categories', 'Categories', 20),
  allergens: (v) => listSetting(v, 'allergens', 'Allergens', 40),
  backup_dir: (v) => {
    const dir = V.str(v, 'backup_dir', 'Backup folder', { max: 260 });
    if (dir && !path.isAbsolute(dir)) V.fail('backup_dir', 'Backup folder must be a full path, for example E:\\TillBackup.');
    return dir;
  },
  backup_time: (v) => V.time(v, 'backup_time', 'Backup time'),
  printer_target: (v) => {
    const t = V.str(v, 'printer_target', 'Printer', { max: 200 });
    if (t.startsWith('printer:')) {
      const name = t.slice(8).trim();
      if (!name || /[\x00-\x1f"]/.test(name)) V.fail('printer_target', 'Choose a printer from the list.');
      return 'printer:' + name;
    }
    if (t && !t.startsWith('cmd:') && !/^COM\d{1,3}$/i.test(t) && !path.isAbsolute(t) && !t.startsWith('\\\\')) {
      V.fail('printer_target', 'Printer must be a printer from the list, a COM port (COM5), a device path, or a command starting with cmd:.');
    }
    if (t.startsWith('cmd:') && !t.includes('{file}')) V.fail('printer_target', 'A printer command must include {file}.');
    return t;
  },
  vat_on: (v) => (V.bool(v === '1' ? true : v === '0' ? false : v, 'vat_on', 'Add VAT') ? '1' : '0'),
  card_fee_on: (v) => (V.bool(v === '1' ? true : v === '0' ? false : v, 'card_fee_on', 'Card fee') ? '1' : '0'),
  card_fee: (v) => {
    const c = V.int(v, 'card_fee', 'Card fee', { min: 0 });
    if (c > CARD_FEE_MAX) V.fail('card_fee', `The card fee can be at most ${formatMoney(CARD_FEE_MAX, '')}.`);
    return String(c);
  },
  sound_new_order: (v) => (V.bool(v === '1' ? true : v === '0' ? false : v, 'sound_new_order', 'Sound') ? '1' : '0'),
};
route('PUT', /^\/api\/settings$/, async ({ req, sess }) => {
  requireOwner(sess);
  const b = await readJson(req);
  const unknown = Object.keys(b).filter((k) => !SETTING_RULES[k]);
  if (unknown.length) V.fail(unknown[0], `Unknown setting: ${unknown[0]}.`);
  // Check every field first; save only when all are valid.
  const clean = {};
  for (const [k, rule] of Object.entries(SETTING_RULES)) if (b[k] !== undefined) clean[k] = rule(b[k]);
  if (clean.categories) {
    const cats = JSON.parse(clean.categories);
    const used = db.prepare('SELECT DISTINCT category FROM items WHERE active = 1').all().map((r) => r.category).filter((c) => !cats.includes(c));
    if (used.length) V.fail('categories', `Items still use the category "${used[0]}". Move them first.`);
  }
  const cur = (k) => (clean[k] !== undefined ? clean[k] : (db.prepare('SELECT value FROM settings WHERE key = ?').get(k) || {}).value);
  if (cur('vat_on') === '1' && !(Number(cur('default_tax_rate')) > 0)) V.fail('default_tax_rate', 'Enter the VAT percentage, for example 14.');
  tx(db, () => { for (const [k, v] of Object.entries(clean)) setSetting(k, v); });
  broadcast('settings');
  return getSettings();
});

// ---- staff ----
route('GET', /^\/api\/staff$/, ({ sess }) => {
  requireOwner(sess);
  return db.prepare('SELECT id, name, username, email, role, active, pending, password_hash IS NOT NULL AS has_password, last_login, created_at FROM staff ORDER BY pending DESC, name').all()
    .map((s) => ({ ...s, active: !!s.active, pending: !!s.pending, has_password: !!s.has_password }));
});
// The owner can add someone directly with a starting password.
route('POST', /^\/api\/staff$/, async ({ req, sess }) => {
  requireOwner(sess);
  const b = await readJson(req);
  const name = V.str(b.name, 'name', 'Name', { required: true, max: 30 });
  if (nameTaken('staff', name, 0, false)) V.fail('name', 'Someone already has that name.');
  const username = V.username(b.username);
  if (db.prepare('SELECT 1 FROM staff WHERE username = ?').get(username)) V.fail('username', 'That username is taken.');
  const password = V.password(b.password, 'password', 'Starting password', { name: username });
  const pin = V.pin(b.pin);
  const role = V.oneOf(b.role || 'staff', 'role', 'Role', ['owner', 'staff']);
  if (db.prepare('SELECT pin_hash FROM staff').all().some((s) => checkPin(pin, s.pin_hash))) V.fail('pin', 'Someone already uses that PIN.');
  db.prepare('INSERT INTO staff(name, username, password_hash, pin_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, username, hashPin(password), hashPin(pin), role, nowIso());
  return { ok: true };
});
route('PUT', /^\/api\/staff\/(\d+)$/, async ({ req, sess, m }) => {
  requireOwner(sess);
  const id = V.id(m[1], 'id', 'Person');
  const b = await readJson(req);
  const st = mustFind('staff', id, 'Person');
  const name = b.name === undefined ? st.name : V.str(b.name, 'name', 'Name', { required: true, max: 30 });
  if (nameTaken('staff', name, id, false)) V.fail('name', 'Someone already has that name.');
  const username = b.username === undefined || b.username === '' ? st.username : V.username(b.username);
  if (username && db.prepare('SELECT 1 FROM staff WHERE username = ? AND id != ?').get(username, id)) V.fail('username', 'That username is taken.');
  const pin = b.pin === undefined || b.pin === '' ? null : V.pin(b.pin);
  if (pin && db.prepare('SELECT id, pin_hash FROM staff WHERE id != ?').all(id).some((s) => checkPin(pin, s.pin_hash))) V.fail('pin', 'Someone already uses that PIN.');
  const password = b.password === undefined || b.password === '' ? null : V.password(b.password, 'password', 'New password', { name: username || '' });
  if (password && !username) V.fail('username', 'Give this person a username first.');
  const role = b.role === undefined ? st.role : V.oneOf(b.role, 'role', 'Role', ['owner', 'staff']);
  const active = b.active === undefined ? st.active : (V.bool(b.active, 'active', 'Can sign in') ? 1 : 0);
  const pending = V.bool(b.approve, 'approve', 'Approve') ? 0 : st.pending;
  if (st.role === 'owner' && (role !== 'owner' || !active)) {
    const owners = db.prepare("SELECT count(*) AS n FROM staff WHERE role = 'owner' AND active = 1 AND pending = 0 AND id != ?").get(id).n;
    if (owners === 0) V.fail('role', 'Keep at least one active owner.');
  }
  db.prepare(`UPDATE staff SET name = ?, username = ?, role = ?, active = ?, pending = ?, pin_hash = ?, password_hash = ?,
    failed_logins = CASE WHEN ? THEN 0 ELSE failed_logins END, locked_until = CASE WHEN ? THEN NULL ELSE locked_until END WHERE id = ?`).run(
    name, username, role, active, pending, pin ? hashPin(pin) : st.pin_hash, password ? hashPin(password) : st.password_hash,
    password ? 1 : 0, password ? 1 : 0, id);
  if (!active || password) endSessions(id, id === sess.staff_id ? sess.token : '');
  return { ok: true };
});
// Turn down a sign-up request.
route('DELETE', /^\/api\/staff\/(\d+)$/, ({ sess, m }) => {
  requireOwner(sess);
  const id = V.id(m[1], 'id', 'Person');
  const st = mustFind('staff', id, 'Person');
  if (!st.pending) V.fail('id', 'Only sign-up requests can be deleted. Switch the person off instead.');
  db.prepare('DELETE FROM staff WHERE id = ?').run(id);
  return { ok: true };
});

// ---- items ----
function cleanItem(b, old = {}) {
  const v = { ...old, ...b };
  const cats = settingList('categories', ['food', 'drinks', 'extras']);
  const allergens = settingList('allergens', []);
  const item = {
    name: V.str(v.name, 'name', 'Name', { required: true, max: 60 }),
    price: V.money(v.price, 'price', 'Price'),
    category: V.oneOf(v.category, 'category', 'Category', cats),
    barcode: V.str(v.barcode, 'barcode', 'Barcode', { max: 40, pattern: /^[A-Za-z0-9._-]+$/, patternMsg: 'Barcode can only use letters, digits, dots, dashes and underscores.' }) || null,
    allergens: JSON.stringify(V.strList(v.allergens, 'allergens', 'Allergens', { max: 30, allowed: allergens })),
    tax_rate: V.num(v.tax_rate, 'tax_rate', 'Tax rate', { required: false, min: 0, max: 100 }),
    track_stock: V.bool(v.track_stock, 'track_stock', 'Count stock') ? 1 : 0,
    stock: V.int(v.stock ?? 0, 'stock', 'Stock', { min: -99999, max: 99999 }),
    low_stock: V.int(v.low_stock ?? 0, 'low_stock', 'Low stock warning', { min: 0, max: 99999 }),
    sold_out: V.bool(v.sold_out, 'sold_out', 'Sold out') ? 1 : 0,
    active: v.active === undefined || V.bool(v.active, 'active', 'Active') ? 1 : 0,
    sort: V.int(v.sort ?? 0, 'sort', 'Sort order', { min: -9999, max: 9999 }),
  };
  return item;
}
function checkItemUnique(it, id) {
  if (nameTaken('items', it.name, id)) V.fail('name', `There is already an item called ${it.name}.`);
  if (it.barcode && db.prepare('SELECT 1 FROM items WHERE barcode = ? AND active = 1 AND id != ?').get(it.barcode, id || 0)) V.fail('barcode', 'Another item already has that barcode.');
}
route('POST', /^\/api\/items$/, async ({ req }) => {
  const b = await readJson(req);
  const it = cleanItem(b);
  checkItemUnique(it, 0);
  const r = db.prepare(`INSERT INTO items (name, price, category, barcode, allergens, tax_rate, track_stock, stock, start_stock, low_stock, sold_out, active, sort, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(it.name, it.price, it.category, it.barcode, it.allergens, it.tax_rate,
    it.track_stock, it.stock, it.stock, it.low_stock, it.sold_out, it.active, it.sort, nowIso());
  broadcast('menu');
  return itemRow(db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(r.lastInsertRowid));
});
route('PUT', /^\/api\/items\/(\d+)$/, async ({ req, m }) => {
  const id = V.id(m[1], 'id', 'Item');
  const old = db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(id);
  if (!old) throw new HttpError(404, 'Item not found.');
  const b = await readJson(req);
  const it = cleanItem(b, itemRow(old));
  checkItemUnique(it, id);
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
  const id = V.id(m[1], 'id', 'Item');
  mustFind('items', id, 'Item');
  const inDeal = db.prepare('SELECT name, item_ids FROM deals WHERE active = 1').all().find((d) => J(d.item_ids, []).includes(id));
  if (inDeal) V.fail('id', `This item is part of the meal deal "${inDeal.name}". Change or delete the deal first.`);
  // Kept in the database so old sales still make sense; hidden from the menu.
  db.prepare('UPDATE items SET active = 0, barcode = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/items\/(\d+)\/soldout$/, async ({ req, m }) => {
  const id = V.id(m[1], 'id', 'Item');
  mustFind('items', id, 'Item');
  const b = await readJson(req);
  const soldOut = V.bool(b.sold_out, 'sold_out', 'Sold out', { required: true });
  db.prepare('UPDATE items SET sold_out = ?, updated_at = ? WHERE id = ?').run(soldOut ? 1 : 0, nowIso(), id);
  broadcast('menu');
  return { ok: true };
});
route('PUT', /^\/api\/items\/(\d+)\/photo$/, async ({ req, m }) => {
  const id = V.id(m[1], 'id', 'Item');
  mustFind('items', id, 'Item');
  const b = await readJson(req);
  if (b.data === null || b.data === '' || b.data === undefined) {
    db.prepare('UPDATE items SET photo = NULL, photo_type = NULL, photo_v = photo_v + 1 WHERE id = ?').run(id);
  } else {
    const mm = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(b.data));
    if (!mm) V.fail('photo', 'Photo must be a JPEG, PNG or WebP image.');
    const buf = Buffer.from(mm[2], 'base64');
    if (buf.length > 1024 * 1024) V.fail('photo', 'Photo is too large (1 MB at most).');
    const magic = { 'image/jpeg': [0xff, 0xd8], 'image/png': [0x89, 0x50], 'image/webp': [0x52, 0x49] }[mm[1]];
    if (buf[0] !== magic[0] || buf[1] !== magic[1]) V.fail('photo', 'That file is not a real picture.');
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
  const list = V.arr(b.items, 'items', 'Stock counts', { min: 1, max: 2000 }).map((it, i) => {
    if (!it || typeof it !== 'object') V.fail('items', `Row ${i + 1} is not valid.`);
    const id = V.id(it.id, 'items', `Row ${i + 1} item`);
    const row = mustFind('items', id, 'Item');
    return {
      id,
      track_stock: V.bool(it.track_stock, 'items', `${row.name}: count stock`),
      stock: V.int(it.stock, 'items', `${row.name}: count`, { min: 0, max: 99999 }),
      low_stock: V.int(it.low_stock, 'items', `${row.name}: warn at`, { min: 0, max: 99999 }),
    };
  });
  tx(db, () => {
    for (const it of list) {
      const stock = it.stock;
      db.prepare('UPDATE items SET track_stock = ?, stock = ?, start_stock = ?, low_stock = ?, sold_out = CASE WHEN ? = 1 AND ? <= 0 THEN 1 WHEN ? = 1 AND ? > 0 THEN 0 ELSE sold_out END, updated_at = ? WHERE id = ?')
        .run(it.track_stock ? 1 : 0, stock, stock, it.low_stock,
          it.track_stock ? 1 : 0, stock, it.track_stock ? 1 : 0, stock, nowIso(), it.id);
    }
  });
  broadcast('menu');
  return { ok: true };
});

// ---- add-ons, deals, menus, events: simple lists ----
route('POST', /^\/api\/addons(?:\/(\d+))?$/, async ({ req, m }) => {
  const id = m[1] ? V.id(m[1], 'id', 'Add-on') : 0;
  if (id) mustFind('addons', id, 'Add-on');
  const b = await readJson(req);
  const name = V.str(b.name, 'name', 'Name', { required: true, max: 40 });
  if (nameTaken('addons', name, id)) V.fail('name', `There is already an add-on called ${name}.`);
  const price = V.money(b.price, 'price', 'Extra price');
  const cats = JSON.stringify(V.strList(b.categories, 'categories', 'Categories', { max: 20, allowed: [...settingList('categories', []), 'deal'] }));
  const active = b.active === undefined || V.bool(b.active, 'active', 'Show this add-on') ? 1 : 0;
  if (id) db.prepare('UPDATE addons SET name=?, price=?, categories=?, active=? WHERE id=?').run(name, price, cats, active, id);
  else db.prepare('INSERT INTO addons(name, price, categories) VALUES (?, ?, ?)').run(name, price, cats);
  broadcast('menu');
  return { ok: true };
});
route('DELETE', /^\/api\/addons\/(\d+)$/, ({ m }) => {
  const id = V.id(m[1], 'id', 'Add-on');
  mustFind('addons', id, 'Add-on');
  db.prepare('DELETE FROM addons WHERE id = ?').run(id);
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/deals(?:\/(\d+))?$/, async ({ req, m }) => {
  const id = m[1] ? V.id(m[1], 'id', 'Meal deal') : 0;
  if (id) mustFind('deals', id, 'Meal deal');
  const b = await readJson(req);
  const name = V.str(b.name, 'name', 'Name', { required: true, max: 60 });
  if (nameTaken('deals', name, id)) V.fail('name', `There is already a meal deal called ${name}.`);
  const price = V.money(b.price, 'price', 'Deal price', { min: 1 });
  const ids = V.ids(b.item_ids, 'item_ids', 'Items in the deal', { max: 10 });
  if (ids.length < 2) V.fail('item_ids', 'Pick at least two items for a meal deal.');
  let full = 0;
  for (const itemId of ids) {
    const it = db.prepare('SELECT name, price, active FROM items WHERE id = ?').get(itemId);
    if (!it || !it.active) V.fail('item_ids', 'One of the items in the deal is no longer on the menu.');
    full += it.price;
  }
  if (price >= full) V.fail('price', `The deal price should be less than the items bought one by one (${(full / 100).toFixed(2)}).`);
  const rate = V.num(b.tax_rate, 'tax_rate', 'Tax rate', { required: false, min: 0, max: 100 });
  const soldOut = V.bool(b.sold_out, 'sold_out', 'Sold out') ? 1 : 0;
  const active = b.active === undefined || V.bool(b.active, 'active', 'Active') ? 1 : 0;
  if (id) db.prepare('UPDATE deals SET name=?, price=?, item_ids=?, tax_rate=?, sold_out=?, active=? WHERE id=?')
    .run(name, price, JSON.stringify(ids), rate, soldOut, active, id);
  else db.prepare('INSERT INTO deals(name, price, item_ids, tax_rate) VALUES (?, ?, ?, ?)').run(name, price, JSON.stringify(ids), rate);
  broadcast('menu');
  return { ok: true };
});
route('DELETE', /^\/api\/deals\/(\d+)$/, ({ m }) => {
  const id = V.id(m[1], 'id', 'Meal deal');
  mustFind('deals', id, 'Meal deal');
  db.prepare('UPDATE deals SET active = 0 WHERE id = ?').run(id);
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/deals\/(\d+)\/soldout$/, async ({ req, m }) => {
  const id = V.id(m[1], 'id', 'Meal deal');
  mustFind('deals', id, 'Meal deal');
  const b = await readJson(req);
  const soldOut = V.bool(b.sold_out, 'sold_out', 'Sold out', { required: true });
  db.prepare('UPDATE deals SET sold_out = ? WHERE id = ?').run(soldOut ? 1 : 0, id);
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/menus(?:\/(\d+))?$/, async ({ req, m }) => {
  let id = m[1] ? V.id(m[1], 'id', 'Menu') : 0;
  if (id) mustFind('menus', id, 'Menu');
  const b = await readJson(req);
  const name = V.str(b.name, 'name', 'Name', { required: true, max: 60 });
  if (nameTaken('menus', name, id, false)) V.fail('name', `There is already a menu called ${name}.`);
  const itemIds = V.ids(b.item_ids, 'item_ids', 'Items', { max: 2000 });
  const dealIds = V.ids(b.deal_ids, 'deal_ids', 'Meal deals', { max: 500 });
  if (!itemIds.length && !dealIds.length) V.fail('item_ids', 'Pick at least one item for the menu.');
  for (const x of itemIds) if (!db.prepare('SELECT 1 FROM items WHERE id = ? AND active = 1').get(x)) V.fail('item_ids', 'One of the items is no longer on the menu.');
  for (const x of dealIds) if (!db.prepare('SELECT 1 FROM deals WHERE id = ? AND active = 1').get(x)) V.fail('deal_ids', 'One of the meal deals no longer exists.');
  const items = JSON.stringify(itemIds);
  const deals = JSON.stringify(dealIds);
  if (id) db.prepare('UPDATE menus SET name=?, item_ids=?, deal_ids=? WHERE id=?').run(name, items, deals, id);
  else id = Number(db.prepare('INSERT INTO menus(name, item_ids, deal_ids) VALUES (?, ?, ?)').run(name, items, deals).lastInsertRowid);
  broadcast('menu');
  return { id };
});
route('DELETE', /^\/api\/menus\/(\d+)$/, ({ m }) => {
  const id = V.id(m[1], 'id', 'Menu');
  mustFind('menus', id, 'Menu');
  db.prepare('DELETE FROM menus WHERE id = ?').run(id);
  if (getSettings().active_menu_id === String(id)) setSetting('active_menu_id', '0');
  broadcast('menu');
  broadcast('settings');
  return { ok: true };
});
route('POST', /^\/api\/menus\/(\d+)\/activate$/, ({ m }) => {
  const id = V.int(m[1], 'id', 'Menu', { min: 0 });
  if (id) mustFind('menus', id, 'Menu');
  setSetting('active_menu_id', String(id));
  broadcast('settings');
  broadcast('menu');
  return { ok: true };
});
route('POST', /^\/api\/events(?:\/(\d+))?$/, async ({ req, m }) => {
  let id = m[1] ? V.id(m[1], 'id', 'Event') : 0;
  if (id) mustFind('events', id, 'Event');
  const b = await readJson(req);
  const name = V.str(b.name, 'name', 'Name', { required: true, max: 60 });
  if (nameTaken('events', name, id, false)) V.fail('name', `There is already an event called ${name}.`);
  const location = V.str(b.location, 'location', 'Location', { max: 80 });
  const notes = V.str(b.notes, 'notes', 'Notes', { max: 300, multiline: true });
  const active = b.active === undefined || V.bool(b.active, 'active', 'Active') ? 1 : 0;
  if (id) db.prepare('UPDATE events SET name=?, location=?, notes=?, active=? WHERE id=?').run(name, location, notes, active, id);
  else id = Number(db.prepare('INSERT INTO events(name, location, notes, created_at) VALUES (?, ?, ?, ?)').run(name, location, notes, nowIso()).lastInsertRowid);
  broadcast('day');
  broadcast('menu');
  return { id };
});

// ---- selling day ----
route('GET', /^\/api\/day(?:\/(\d+))?$/, ({ m }) => {
  const day = m[1] ? mustFind('days', V.id(m[1], 'id', 'Day'), 'Day') : (currentDay() || db.prepare('SELECT * FROM days ORDER BY id DESC LIMIT 1').get());
  return dayReport(day || null);
});
function checkEvent(v) {
  const evId = V.id(v, 'event_id', 'Event', { required: false });
  if (evId) {
    const ev = mustFind('events', evId, 'Event');
    if (!ev.active) V.fail('event_id', 'That event is switched off.');
  }
  return evId;
}
route('POST', /^\/api\/day\/open$/, async ({ req, sess }) => {
  const b = await readJson(req);
  if (currentDay()) V.fail('day', 'A day is already open. Close it first.');
  const evId = checkEvent(b.event_id);
  const float = V.money(b.opening_float ?? 0, 'opening_float', 'Cash float', { max: 1000000 });
  if (evId) setSetting('last_event_id', evId);
  const day = openDay(sess.staff_name, evId, float);
  broadcast('day');
  return day;
});
route('POST', /^\/api\/day\/update$/, async ({ req }) => {
  const b = await readJson(req);
  const day = currentDay();
  if (!day) V.fail('day', 'No day is open.');
  const evId = checkEvent(b.event_id);
  const float = b.opening_float === undefined ? day.opening_float : V.money(b.opening_float, 'opening_float', 'Cash float', { max: 1000000 });
  setSetting('last_event_id', evId || '');
  db.prepare('UPDATE days SET event_id = ?, opening_float = ? WHERE id = ?').run(evId, float, day.id);
  broadcast('day');
  return { ok: true };
});
route('POST', /^\/api\/day\/close$/, async ({ req, sess }) => {
  const b = await readJson(req);
  const day = currentDay();
  if (!day) V.fail('day', 'No day is open.');
  const counted = V.money(b.counted_cash, 'counted_cash', 'Cash counted', { max: 10000000 });
  const note = V.str(b.note, 'note', 'Note', { max: 300, multiline: true });
  const open = db.prepare("SELECT count(*) AS n FROM sales WHERE day_id = ? AND status IN ('open','ready') AND refunded = 0").get(day.id).n;
  const expected = expectedCash(day);
  const leftovers = db.prepare('SELECT id, name, start_stock, stock FROM items WHERE track_stock = 1 AND active = 1 ORDER BY name').all();
  tx(db, () => {
    db.prepare("UPDATE sales SET status = 'collected', collected_at = ? WHERE day_id = ? AND status IN ('open','ready')").run(nowIso(), day.id);
    db.prepare('UPDATE days SET closed_at=?, closed_by=?, expected_cash=?, counted_cash=?, cash_difference=?, close_note=?, leftovers=? WHERE id=?')
      .run(nowIso(), sess.staff_name, expected, counted, counted - expected, note, JSON.stringify(leftovers), day.id);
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
  const limit = V.int(url.searchParams.get('limit') || 60, 'limit', 'Limit', { min: 1, max: 500 });
  return db.prepare(`SELECT d.*, e.name AS event_name, (SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.day_id = d.id AND s.refunded = 0) AS total,
    (SELECT count(*) FROM sales s WHERE s.day_id = d.id AND s.refunded = 0) AS orders
    FROM days d LEFT JOIN events e ON e.id = d.event_id ORDER BY d.id DESC LIMIT ?`).all(limit);
});
route('POST', /^\/api\/costs$/, async ({ req }) => {
  const b = await readJson(req);
  const desc = V.str(b.description, 'description', 'Cost description', { required: true, max: 80 });
  const amount = V.money(b.amount, 'amount', 'Cost amount', { min: 1, max: 10000000 });
  let dayId = V.id(b.day_id, 'day_id', 'Day', { required: false });
  if (dayId) mustFind('days', dayId, 'Day');
  else dayId = (currentDay() || {}).id;
  if (!dayId) V.fail('day_id', 'Open a day first.');
  db.prepare('INSERT INTO costs(day_id, description, amount, created_at) VALUES (?, ?, ?, ?)').run(dayId, desc, amount, nowIso());
  broadcast('day');
  return { ok: true };
});
route('DELETE', /^\/api\/costs\/(\d+)$/, ({ m }) => {
  const id = V.id(m[1], 'id', 'Cost');
  mustFind('costs', id, 'Cost');
  db.prepare('DELETE FROM costs WHERE id = ?').run(id);
  broadcast('day');
  return { ok: true };
});

// ---- sales ----
route('POST', /^\/api\/sales$/, async ({ req, sess }) => createSale(await readJson(req), sess));
route('GET', /^\/api\/sales$/, ({ url }) => {
  const q = url.searchParams;
  let rows;
  if (q.get('day_id')) rows = db.prepare('SELECT * FROM sales WHERE day_id = ? ORDER BY created_at DESC').all(V.id(q.get('day_id'), 'day_id', 'Day'));
  else if (q.get('queue')) {
    const day = currentDay();
    rows = day ? db.prepare("SELECT * FROM sales WHERE day_id = ? AND refunded = 0 AND (status IN ('open','ready') OR (status = 'collected' AND collected_at > ?)) ORDER BY created_at").all(day.id, new Date(Date.now() - 15 * 60000).toISOString()) : [];
  } else {
    const from = queryDate(q, 'from', localDate());
    const to = queryDate(q, 'to', from);
    checkRange(from, to);
    // By the time each sale was made, so a selling day left open past midnight
    // does not hide today's sales under the day it was opened.
    const [start, end] = localRange(from, to);
    rows = db.prepare('SELECT * FROM sales WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 2000').all(start, end);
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
  const status = V.oneOf(b.status, 'status', 'Status', ['open', 'ready', 'collected']);
  const s = db.prepare('SELECT * FROM sales WHERE id = ?').get(m[1]);
  if (!s) throw new HttpError(404, 'Sale not found.');
  if (s.refunded) V.fail('status', 'This sale was refunded.');
  const t = nowIso();
  db.prepare('UPDATE sales SET status = ?, ready_at = CASE WHEN ? = \'ready\' THEN ? WHEN ? = \'open\' THEN NULL ELSE ready_at END, collected_at = CASE WHEN ? = \'collected\' THEN ? ELSE NULL END WHERE id = ?')
    .run(status, status, t, status, status, t, s.id);
  broadcast('sales', { event: 'status', id: s.id, status });
  return { ok: true };
});
route('POST', /^\/api\/sales\/([A-Za-z0-9-]+)\/refund$/, async ({ req, m, sess }) => {
  const b = await readJson(req);
  const reason = V.str(b.reason, 'reason', 'Reason for the refund', { required: true, min: 3, max: 200 });
  const restock = V.bool(b.restock, 'restock', 'Put back in stock');
  const s = saleFull(m[1]);
  if (!s) throw new HttpError(404, 'Sale not found.');
  if (s.refunded) return { ok: true, already: true };
  let stockChanged = false;
  tx(db, () => {
    db.prepare("UPDATE sales SET refunded = 1, refund_reason = ?, refunded_at = ?, refunded_by = ?, status = CASE WHEN status = 'collected' THEN status ELSE 'collected' END WHERE id = ?")
      .run(reason, nowIso(), sess.staff_name, s.id);
    if (restock) stockChanged = applyStock(s.lines, +1);
  });
  broadcast('sales', { event: 'refund', id: s.id });
  if (stockChanged) broadcast('menu');
  return { ok: true };
});

// ---- deleting orders (mistakes and tests) ----
function audit(action, sess, approvedBy, reason, summary, detail) {
  db.prepare('INSERT INTO audit_log(at, action, staff_name, approved_by, reason, summary, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(nowIso(), action, sess.staff_name, approvedBy || null, reason || null, summary || null, detail ? JSON.stringify(detail) : null);
}
// An owner approves by typing their PIN on the device that asks.
function ownerByPin(req, pin) {
  const ip = clientIp(req);
  pinLimit.check(ip);
  const p = String(pin || '');
  if (!/^\d{4,8}$/.test(p)) V.fail('approver_pin', 'Enter an owner PIN (4 to 8 digits).');
  const owner = db.prepare("SELECT * FROM staff WHERE role = 'owner' AND active = 1 AND pending = 0").all().find((s) => checkPin(p, s.pin_hash));
  if (!owner) {
    pinLimit.fail(ip);
    V.fail('approver_pin', 'That is not an owner PIN.');
  }
  pinLimit.ok(ip);
  return owner;
}
function needOwnerPassword(sess, password) {
  const st = db.prepare('SELECT * FROM staff WHERE id = ?').get(sess.staff_id);
  if (!st.password_hash) V.fail('password', 'Set a password for your account first (Settings, My account).');
  if (typeof password !== 'string' || !password) V.fail('password', 'Enter your password.');
  if (accountLocked(st)) throw new HttpError(429, 'Too many wrong passwords. Try again later.');
  if (!checkPin(password, st.password_hash)) { noteFailedLogin(st); V.fail('password', 'Your password is wrong.'); }
}
// Remove sales for good. Items of sales that were not refunded go back in stock if asked.
function removeSales(sales, restock) {
  let stockChanged = false;
  for (const s of sales) {
    if (restock && !s.refunded) stockChanged = applyStock(s.lines, +1) || stockChanged;
    db.prepare('DELETE FROM sale_lines WHERE sale_id = ?').run(s.id);
    db.prepare('DELETE FROM sales WHERE id = ?').run(s.id);
  }
  return stockChanged;
}
const saleSummary = (s) => `Order ${s.order_label || s.order_no} (invoice ${s.invoice_no}), ${(s.total / 100).toFixed(2)} ${s.payment_method}, ${s.lines.map((l) => `${l.qty} ${l.name}`).join(', ')}`;

route('POST', /^\/api\/sales\/([A-Za-z0-9-]+)\/delete$/, async ({ req, m, sess }) => {
  const b = await readJson(req);
  const reason = V.str(b.reason, 'reason', 'Reason', { required: true, min: 3, max: 200 });
  const restock = b.restock === undefined ? true : V.bool(b.restock, 'restock', 'Put back in stock');
  const s = saleFull(m[1]);
  if (!s) throw new HttpError(404, 'Order not found. It may already be deleted.');
  const owner = ownerByPin(req, b.approver_pin);
  let stockChanged = false;
  tx(db, () => {
    stockChanged = removeSales([s], restock);
    // If it was the last order of the open day, give its number back.
    const day = currentDay();
    if (day && day.id === s.day_id && day.next_order_no === s.order_no + 1) {
      db.prepare('UPDATE days SET next_order_no = ? WHERE id = ?').run(s.order_no, day.id);
    }
    audit('delete_order', sess, owner.name, reason, saleSummary(s), s);
  });
  broadcast('sales', { event: 'delete', id: s.id });
  if (stockChanged) broadcast('menu');
  return { ok: true, approved_by: owner.name };
});

// Clear test sales before going live, or today's sales after practising.
route('POST', /^\/api\/sales\/reset$/, async ({ req, sess }) => {
  requireOwner(sess);
  const b = await readJson(req);
  const scope = V.oneOf(b.scope, 'scope', 'What to delete', ['today', 'all']);
  if (b.confirm !== 'RESET') V.fail('confirm', 'Type RESET in capital letters to confirm.');
  needOwnerPassword(sess, b.password);
  const restock = V.bool(b.restock, 'restock', 'Put back in stock');
  const day = currentDay();
  if (scope === 'today' && !day) V.fail('scope', 'No day is open, so there are no sales for today.');
  const backup = backupNow('before-reset'); // a copy of everything first
  let count = 0, total = 0, stockChanged = false;
  tx(db, () => {
    const ids = scope === 'all'
      ? db.prepare('SELECT id FROM sales').all()
      : db.prepare('SELECT id FROM sales WHERE day_id = ?').all(day.id);
    const sales = ids.map((r) => saleFull(r.id)).filter(Boolean);
    count = sales.length;
    total = sales.reduce((t, s) => t + (s.refunded ? 0 : s.total), 0);
    stockChanged = removeSales(sales, restock);
    if (scope === 'all') {
      db.exec('DELETE FROM costs; DELETE FROM days;');
    } else {
      db.prepare('UPDATE days SET next_order_no = 1 WHERE id = ?').run(day.id);
    }
    audit('reset_sales', sess, sess.staff_name, scope === 'all' ? 'All sales, days and costs' : "Today's sales",
      `${count} orders deleted, ${(total / 100).toFixed(2)} in takings. Backup: ${path.basename(backup.file)}`, { scope, count, total, backup: path.basename(backup.file) });
  });
  broadcast('sales', { event: 'reset' });
  broadcast('day');
  if (stockChanged) broadcast('menu');
  return { ok: true, count, total, backup: path.basename(backup.file), warning: backup.warning || null };
});

route('GET', /^\/api\/audit$/, ({ sess, url }) => {
  requireOwner(sess);
  const limit = V.int(url.searchParams.get('limit') || 50, 'limit', 'Limit', { min: 1, max: 500 });
  return db.prepare('SELECT id, at, action, staff_name, approved_by, reason, summary FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
});

// ---- reports ----
route('GET', /^\/api\/reports\/period$/, ({ url }) => {
  const q = url.searchParams;
  const to = queryDate(q, 'to', localDate());
  const from = queryDate(q, 'from', to);
  checkRange(from, to);
  const group = V.oneOf(q.get('group') || 'day', 'group', 'Group', ['day', 'week', 'month']);
  return periodReport(from, to, group);
});
route('GET', /^\/api\/reports\/events$/, ({ url }) => {
  const q = url.searchParams;
  const from = queryDate(q, 'from', '2000-01-01');
  const to = queryDate(q, 'to', '2999-12-31');
  checkRange(from, to);
  return eventsReport(from, to);
});

// ---- export ----
function exportRows(from, to) {
  const [start, end] = localRange(from, to);
  const sales = db.prepare(`SELECT s.*, e.name AS event_name FROM sales s JOIN days d ON d.id = s.day_id
    LEFT JOIN events e ON e.id = d.event_id WHERE s.created_at >= ? AND s.created_at < ? ORDER BY s.created_at`).all(start, end);
  const c = (v) => (v == null ? null : v / 100);
  const salesHeaders = ['Date', 'Event', 'Invoice no', 'Order no', 'Offline label', 'Time', 'Taken by', 'Register', 'Customer',
    'Subtotal', 'Discount', 'Discount note', 'Card fee', 'Total', 'Tax', 'Payment', 'Cash given', 'Change', 'Status', 'Refunded', 'Refund reason', 'Taken offline', 'Sale id'];
  const salesRows = sales.map((s) => [saleDate(s.created_at), s.event_name || '', s.invoice_no, s.order_no, s.order_label || '', localTime(new Date(s.created_at)),
    s.staff_name, s.reg_no, s.customer_name || '', c(s.subtotal), c(s.discount_amount), s.discount_note || '', c(s.card_fee || 0), c(s.total), c(s.tax_total),
    s.payment_method, c(s.tendered), c(s.change_given), s.status, s.refunded ? 'yes' : 'no', s.refund_reason || '', s.offline ? 'yes' : 'no', s.id]);
  const lines = db.prepare(`SELECT l.*, s.invoice_no, s.order_no, s.refunded, s.created_at FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    WHERE s.created_at >= ? AND s.created_at < ? ORDER BY s.created_at, l.id`).all(start, end);
  const lineHeaders = ['Date', 'Invoice no', 'Order no', 'Type', 'Item', 'Category', 'Qty', 'Unit price', 'Add-ons', 'Note', 'Free', 'Line total', 'Tax rate %', 'Refunded'];
  const lineRows = lines.map((l) => [saleDate(l.created_at), l.invoice_no, l.order_no, l.kind, l.name, l.category || '', l.qty, c(l.unit_price),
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
  const to = queryDate(q, 'to', localDate());
  const from = queryDate(q, 'from', to);
  checkRange(from, to);
  const what = V.oneOf(q.get('what') || 'sales', 'what', 'Export type', ['sales', 'lines', 'tax']);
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

// ---- restart after an update ----
// Starts a new copy of the till with the files on disk. The new copy loads the code and
// opens the database first; only when it says it is ready does this copy stop, and the
// new one takes over the port. If the new copy fails to start, this one keeps running.
let restarting = false;
let restartError = null;
route('POST', /^\/api\/restart$/, ({ sess }) => {
  requireOwner(sess);
  if (restarting) return { ok: true, already: true };
  restarting = true;
  restartError = null;
  setTimeout(restartSelf, 200);
  return { ok: true };
});
function restartSelf() {
  const args = [path.join(__dirname, 'server.js'), ...process.argv.slice(2).filter((a) => a !== '--open' && a !== '--restarted'), '--restarted'];
  let out = 'ignore';
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); out = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a'); } catch (_) { /* no log file */ }
  const failed = (why) => {
    if (!restarting) return;
    restarting = false;
    restartError = why;
    console.error(`Restart failed: ${why}. The till keeps running the version it started with.`);
  };
  let child;
  try {
    child = spawn(process.execPath, args, { cwd: ROOT, detached: true, stdio: ['ignore', out, out, 'ipc'], windowsHide: true, env: process.env });
  } catch (e) {
    failed(e.message);
    return;
  } finally {
    // The new copy has its own handle to the log file now.
    if (typeof out === 'number') { try { fs.closeSync(out); } catch (_) { /* closed */ } }
  }
  const timer = setTimeout(() => { failed('the new copy did not start within 30 seconds'); try { child.kill(); } catch (_) { /* gone */ } }, 30000);
  child.on('error', (e) => { clearTimeout(timer); failed(e.message); });
  child.on('exit', (code) => { clearTimeout(timer); failed(`the new copy stopped (exit code ${code})`); });
  child.on('message', (m) => {
    if (m !== 'ready' || !restarting) return;
    clearTimeout(timer);
    child.removeAllListeners('exit');
    child.unref();
    console.log(`Restarting with the files on disk (new process ${child.pid}).`);
    server.close();
    for (const c of clients) { try { c.end(); } catch (_) { /* closed */ } }
    shutdown();
  });
}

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
  const name = V.str(b.name, 'name', 'Backup', { required: true, max: 200, pattern: /^[A-Za-z0-9._-]+\.db$/i });
  const dir = V.str(b.dir, 'dir', 'Backup folder', { required: true, max: 260 });
  const match = listBackups().find((x) => x.name === name && x.dir === dir);
  if (!match) throw new HttpError(404, 'Backup not found.');
  return restoreFrom(path.join(match.dir, match.name));
});
route('POST', /^\/api\/restore-upload$/, async ({ req, sess }) => {
  requireOwner(sess);
  const buf = await readBody(req, 500 * 1024 * 1024);
  if (buf.length < 512) V.fail('file', 'That file is not a backup from this app.');
  const tmp = path.join(os.tmpdir(), `bakery-upload-${Date.now()}.db`);
  fs.writeFileSync(tmp, buf);
  try { return restoreFrom(tmp); } finally { fs.unlink(tmp, () => {}); }
});

// ---- printing on the laptop's printer ----
route('GET', /^\/api\/printers$/, async ({ sess }) => {
  requireOwner(sess);
  return { windows: process.platform === 'win32', printers: await listPrinters() };
});
route('POST', /^\/api\/print$/, async ({ req }) => {
  const b = await readJson(req);
  const data = V.str(b.data, 'data', 'Receipt', { required: true, max: 1500000, pattern: /^[A-Za-z0-9+/]+={0,2}$/, patternMsg: 'The receipt data is not valid.' });
  const buf = Buffer.from(data, 'base64');
  if (!buf.length) V.fail('data', 'Nothing to print.');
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
      if (!sess) return send(res, 401, { error: 'Please sign in again.' });
    }
    const out = await r.handler({ req, res, url, m, sess });
    if (!r.raw) send(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Something went wrong on the laptop.' : e.message, field: e.field });
  }
});

// Started by a restart from the app: tell the old copy that this one is ready, then
// wait for it to free the port.
const RESTARTED = process.argv.includes('--restarted');
if (RESTARTED && process.send) {
  // Close the channel only once the message is written, so it is not lost on Windows.
  try { process.send('ready', () => { try { process.disconnect(); } catch (_) { /* closed */ } }); } catch (_) { /* the old copy is gone */ }
}
let listenTries = 0;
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
  if (e.code === 'EADDRINUSE' && RESTARTED && listenTries++ < 80) {
    setTimeout(() => server.listen(PORT, '0.0.0.0'), 250);
    return;
  }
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
