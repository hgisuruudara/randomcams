'use strict';
const crypto = require('node:crypto');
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
  role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('owner', 'staff')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)));
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, device_id TEXT,
  created_at TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT, reg_no INTEGER UNIQUE, last_seen TEXT);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL CHECK (length(trim(name)) > 0), price INTEGER NOT NULL CHECK (price >= 0),
  category TEXT NOT NULL DEFAULT 'food', barcode TEXT,
  allergens TEXT NOT NULL DEFAULT '[]', tax_rate REAL CHECK (tax_rate IS NULL OR tax_rate BETWEEN 0 AND 100),
  photo BLOB, photo_type TEXT, photo_v INTEGER NOT NULL DEFAULT 0,
  track_stock INTEGER NOT NULL DEFAULT 0, stock INTEGER NOT NULL DEFAULT 0,
  start_stock INTEGER NOT NULL DEFAULT 0, low_stock INTEGER NOT NULL DEFAULT 5 CHECK (low_stock >= 0),
  sold_out INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
CREATE TABLE IF NOT EXISTS addons (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL CHECK (length(trim(name)) > 0), price INTEGER NOT NULL CHECK (price >= 0),
  categories TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL CHECK (length(trim(name)) > 0), price INTEGER NOT NULL CHECK (price >= 0),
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
  opened_at TEXT NOT NULL, opened_by TEXT, opening_float INTEGER NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  next_order_no INTEGER NOT NULL DEFAULT 1,
  closed_at TEXT, closed_by TEXT, expected_cash INTEGER, counted_cash INTEGER,
  cash_difference INTEGER, close_note TEXT, leftovers TEXT, backup_file TEXT);
CREATE TABLE IF NOT EXISTS costs (
  id INTEGER PRIMARY KEY, day_id INTEGER NOT NULL, description TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0), created_at TEXT);
CREATE TABLE IF NOT EXISTS sales (
  id TEXT PRIMARY KEY, invoice_no INTEGER UNIQUE, day_id INTEGER NOT NULL,
  order_no INTEGER NOT NULL, order_label TEXT, created_at TEXT NOT NULL, staff_name TEXT,
  device_id TEXT, reg_no INTEGER, customer_name TEXT,
  subtotal INTEGER NOT NULL CHECK (subtotal >= 0),
  discount_type TEXT CHECK (discount_type IS NULL OR discount_type IN ('amount', 'percent')), discount_value REAL,
  discount_amount INTEGER NOT NULL DEFAULT 0, discount_note TEXT,
  total INTEGER NOT NULL CHECK (total >= 0), tax_total INTEGER NOT NULL DEFAULT 0, taxes TEXT,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'card', 'mobile')), tendered INTEGER, change_given INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ready', 'collected')), ready_at TEXT, collected_at TEXT,
  refunded INTEGER NOT NULL DEFAULT 0, refund_reason TEXT, refunded_at TEXT,
  refunded_by TEXT, offline INTEGER NOT NULL DEFAULT 0,
  UNIQUE(day_id, order_no));
CREATE TABLE IF NOT EXISTS sale_lines (
  id INTEGER PRIMARY KEY, sale_id TEXT NOT NULL, kind TEXT NOT NULL,
  ref_id INTEGER, name TEXT NOT NULL, qty INTEGER NOT NULL CHECK (qty > 0),
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0), addons TEXT, note TEXT,
  free INTEGER NOT NULL DEFAULT 0, line_total INTEGER NOT NULL,
  tax_rate REAL NOT NULL DEFAULT 0, components TEXT, category TEXT);
-- Deleted orders and resets, kept so the owner can see who removed what.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL, staff_name TEXT,
  approved_by TEXT, reason TEXT, summary TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_sales_day ON sales(day_id);
CREATE INDEX IF NOT EXISTS idx_lines_sale ON sale_lines(sale_id);
`;

const DEFAULT_SETTINGS = {
  shop_name: 'Ceylonin Herkut / Ceylon Delights',
  shop_address: '',
  shop_phone: '',
  shop_email: '',
  tax_id_label: 'Business ID',
  tax_id: '',
  tax_name: 'VAT',
  default_tax_rate: '0',
  vat_on: '0', // add VAT to sales and print it on the receipt
  card_fee_on: '0', // add card_fee to the total of card payments
  card_fee: '10', // cents
  currency: '€',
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
  // busy_timeout: wait up to 5 s for another connection, as during a restart, instead of failing.
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  migrate(db);
  return db;
}

function hasColumn(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}
function addColumn(db, table, col, def) {
  if (!hasColumn(db, table, col)) { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); return true; }
  return false;
}

// Bring an older database (or an old backup being restored) up to date.
function migrate(db) {
  // Older tills started with GST and ABN. This shop is in Finland: VAT, Business ID,
  // and VAT only when the owner turns it on (vat_on). Done once, so later choices stay.
  if (!db.prepare("SELECT 1 FROM settings WHERE key = 'vat_setup'").get()) {
    db.prepare("UPDATE settings SET value = 'VAT' WHERE key = 'tax_name' AND value = 'GST'").run();
    db.prepare("UPDATE settings SET value = 'Business ID' WHERE key = 'tax_id_label' AND value = 'ABN'").run();
    db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('vat_setup', '1')").run();
  }
  // Older tills showed prices with a $ sign. This shop takes euros. Done once,
  // so an owner who sets another sign in Settings keeps it.
  if (!db.prepare("SELECT 1 FROM settings WHERE key = 'eur_setup'").get()) {
    db.prepare("UPDATE settings SET value = '€' WHERE key = 'currency' AND value = '$'").run();
    db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('eur_setup', '1')").run();
  }
  // Accounts: each person signs in with a username and password.
  addColumn(db, 'staff', 'username', 'TEXT');
  addColumn(db, 'staff', 'email', 'TEXT');
  addColumn(db, 'staff', 'password_hash', 'TEXT');
  addColumn(db, 'staff', 'recovery_hash', 'TEXT');
  addColumn(db, 'staff', 'pending', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'staff', 'failed_logins', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'staff', 'locked_until', 'TEXT');
  addColumn(db, 'staff', 'created_at', 'TEXT');
  addColumn(db, 'staff', 'last_login', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_username ON staff(username) WHERE username IS NOT NULL');
  // A device is trusted after someone signs in on it with a password.
  // Only trusted devices may unlock with a PIN.
  if (addColumn(db, 'devices', 'trusted', 'INTEGER NOT NULL DEFAULT 0')) {
    // Devices that were already in use before accounts existed keep working.
    db.exec('UPDATE devices SET trusted = 1');
  }
  addColumn(db, 'devices', 'trusted_by', 'TEXT');
  addColumn(db, 'sessions', 'kind', "TEXT NOT NULL DEFAULT 'pin'");
  addColumn(db, 'sessions', 'ip', 'TEXT');
  // The card payment fee added to a card sale, in cents (0 when there was none).
  addColumn(db, 'sales', 'card_fee', 'INTEGER NOT NULL DEFAULT 0');
  // The Sales page and the reports find sales by the time they were made.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at)');
  // Code that new staff type to sign up to this shop.
  db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES ('join_code', ?)").run(String(crypto.randomInt(100000, 1000000)));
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
