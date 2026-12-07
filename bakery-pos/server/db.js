'use strict';
// Local SQLite database (one file). Uses the SQLite built into Node.js,
// so nothing has to be compiled or installed.
const fs = require('node:fs');
const path = require('node:path');

// Hide Node's one-line "SQLite is experimental" notice.
const origEmit = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const msg = typeof warning === 'string' ? warning : warning && warning.message;
  if (msg && msg.includes('SQLite is an experimental feature')) return;
  return origEmit.call(process, warning, ...args);
};
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {
  console.error('\n  This till needs Node.js 22.13 or newer (it uses the SQLite built into Node).');
  console.error(`  You have Node.js ${process.versions.node}. Install the current LTS from https://nodejs.org and try again.\n`);
  process.exit(1);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, pin_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, device_id TEXT,
  created_at TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT, reg_no INTEGER UNIQUE, last_seen TEXT);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL,
  category TEXT NOT NULL DEFAULT 'food', barcode TEXT,
  allergens TEXT NOT NULL DEFAULT '[]', tax_rate REAL,
  photo BLOB, photo_type TEXT, photo_v INTEGER NOT NULL DEFAULT 0,
  track_stock INTEGER NOT NULL DEFAULT 0, stock INTEGER NOT NULL DEFAULT 0,
  start_stock INTEGER NOT NULL DEFAULT 0, low_stock INTEGER NOT NULL DEFAULT 5,
  sold_out INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
CREATE TABLE IF NOT EXISTS addons (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL,
  categories TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL,
  item_ids TEXT NOT NULL DEFAULT '[]', tax_rate REAL,
  sold_out INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS menus (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL,
  item_ids TEXT NOT NULL DEFAULT '[]', deal_ids TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, location TEXT, notes TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT);
CREATE TABLE IF NOT EXISTS days (
  id INTEGER PRIMARY KEY, business_date TEXT NOT NULL, event_id INTEGER,
  opened_at TEXT NOT NULL, opened_by TEXT, opening_float INTEGER NOT NULL DEFAULT 0,
  next_order_no INTEGER NOT NULL DEFAULT 1,
  closed_at TEXT, closed_by TEXT, expected_cash INTEGER, counted_cash INTEGER,
  cash_difference INTEGER, close_note TEXT, leftovers TEXT, backup_file TEXT);
CREATE TABLE IF NOT EXISTS costs (
  id INTEGER PRIMARY KEY, day_id INTEGER NOT NULL, description TEXT NOT NULL,
  amount INTEGER NOT NULL, created_at TEXT);
CREATE TABLE IF NOT EXISTS sales (
  id TEXT PRIMARY KEY, invoice_no INTEGER UNIQUE, day_id INTEGER NOT NULL,
  order_no INTEGER NOT NULL, order_label TEXT, created_at TEXT NOT NULL, staff_name TEXT,
  device_id TEXT, reg_no INTEGER, customer_name TEXT,
  subtotal INTEGER NOT NULL, discount_type TEXT, discount_value REAL,
  discount_amount INTEGER NOT NULL DEFAULT 0, discount_note TEXT,
  total INTEGER NOT NULL, tax_total INTEGER NOT NULL DEFAULT 0, taxes TEXT,
  payment_method TEXT NOT NULL, tendered INTEGER, change_given INTEGER,
  status TEXT NOT NULL DEFAULT 'open', ready_at TEXT, collected_at TEXT,
  refunded INTEGER NOT NULL DEFAULT 0, refund_reason TEXT, refunded_at TEXT,
  refunded_by TEXT, offline INTEGER NOT NULL DEFAULT 0,
  UNIQUE(day_id, order_no));
CREATE TABLE IF NOT EXISTS sale_lines (
  id INTEGER PRIMARY KEY, sale_id TEXT NOT NULL, kind TEXT NOT NULL,
  ref_id INTEGER, name TEXT NOT NULL, qty INTEGER NOT NULL,
  unit_price INTEGER NOT NULL, addons TEXT, note TEXT,
  free INTEGER NOT NULL DEFAULT 0, line_total INTEGER NOT NULL,
  tax_rate REAL NOT NULL DEFAULT 0, components TEXT, category TEXT);
CREATE INDEX IF NOT EXISTS idx_sales_day ON sales(day_id);
CREATE INDEX IF NOT EXISTS idx_lines_sale ON sale_lines(sale_id);
`;

const DEFAULT_SETTINGS = {
  shop_name: 'My Bakery',
  shop_address: '',
  shop_phone: '',
  shop_email: '',
  tax_id_label: 'ABN',
  tax_id: '',
  tax_name: 'GST',
  default_tax_rate: '10',
  currency: '$',
  receipt_footer: 'Thank you! Please come again.',
  total_label: 'Take-Out Total',
  categories: JSON.stringify(['food', 'drinks', 'extras']),
  allergens: JSON.stringify(['gluten', 'milk', 'eggs', 'nuts', 'peanuts', 'soy',
    'sesame', 'fish', 'shellfish', 'celery', 'mustard', 'sulphites', 'lupin', 'molluscs']),
  active_menu_id: '0',
  backup_dir: '',
  backup_time: '23:30',
  last_auto_backup: '',
  printer_target: '',
  sound_new_order: '1',
};

function open(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  return db;
}

// Run fn inside one transaction. Node's SQLite is synchronous, so this
// is safe: no other request can run in between.
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  }
}

function isSqliteFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (buf.toString('latin1') !== 'SQLite format 3\u0000') return false;
    const test = new DatabaseSync(file, { readOnly: true });
    const ok = test.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('sales','items','days')").get().n === 3;
    test.close();
    return ok;
  } catch (_) {
    return false;
  }
}

module.exports = { open, tx, isSqliteFile, DEFAULT_SETTINGS };
