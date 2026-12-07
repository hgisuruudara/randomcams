// Sets a new password for an owner account, from the laptop that runs the till.
// For when the owner cannot sign in: no password yet, password forgotten, or
// recovery code lost. Anyone who can run this can already open the database
// file, so it gives no access that the laptop does not already give.
//
// Run: node server/reset-owner.js   (or double-click "Reset owner password (Windows).bat")
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { open } = require('./db');
const V = require('./validate');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.BAKERY_DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'bakery.db');

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(String(pin), salt, 32).toString('hex');
}
function newRecoveryCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += abc[bytes[i] % abc.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let hidden = false;
// While a password is typed, show nothing (like most password prompts).
rl._writeToOutput = function (s) {
  if (!hidden) rl.output.write(s);
};
const lines = [];
let waiting = null;
rl.on('line', (l) => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
rl.on('close', () => { if (waiting) { console.log('\nStopped. Nothing was changed.'); process.exit(1); } });
function ask(q, secret = false) {
  hidden = false;
  rl.output.write(q);
  hidden = secret && !!process.stdin.isTTY;
  if (lines.length) { const l = lines.shift(); hidden = false; if (!process.stdin.isTTY) rl.output.write('\n'); return Promise.resolve(l); }
  return new Promise((res) => { waiting = (l) => { hidden = false; if (secret && process.stdin.isTTY) rl.output.write('\n'); res(l); }; });
}

async function askValid(q, check, secret) {
  for (;;) {
    const v = await ask(q, secret);
    try { return check(v); } catch (e) {
      if (!(e instanceof V.ValidationError)) throw e;
      console.log('  ' + e.message);
    }
  }
}

async function main() {
  console.log('Reset owner password\n');
  if (!fs.existsSync(DB_FILE)) {
    console.log(`No till database was found at ${DB_FILE}.`);
    console.log('Open the till: the first screen, Set up your till, makes the owner account.');
    return 1;
  }
  const db = open(DB_FILE);
  let people = db.prepare("SELECT * FROM staff WHERE role = 'owner' AND pending = 0 ORDER BY id").all();
  if (!people.length) {
    people = db.prepare('SELECT * FROM staff WHERE pending = 0 ORDER BY id').all();
    if (!people.length) {
      console.log('This till has no accounts yet. Open the till: the first screen, Set up your till, makes the owner account.');
      return 1;
    }
    console.log('This till has no owner. Choose the person who should become the owner.');
  }

  let st = people[0];
  if (people.length > 1 || st.role !== 'owner') {
    people.forEach((p, i) => console.log(`  ${i + 1}. ${p.name}  (${p.username ? 'username ' + p.username : 'no username yet'})${p.active ? '' : '  switched off'}`));
    const n = await askValid('Number: ', (v) => {
      const k = Number(String(v).trim());
      if (!Number.isInteger(k) || k < 1 || k > people.length) V.fail('n', `Type a number from 1 to ${people.length}.`);
      return k;
    });
    st = people[n - 1];
  }
  console.log(`\nAccount: ${st.name}`);

  let username = st.username;
  if (username) {
    console.log(`Username: ${username}`);
  } else {
    console.log('This account has no username yet.');
    username = await askValid('Choose a username: ', (v) => {
      const u = V.username(String(v).trim());
      if (db.prepare('SELECT 1 FROM staff WHERE username = ? AND id != ?').get(u, st.id)) V.fail('username', 'That username is taken.');
      return u;
    });
  }

  console.log('\nThe new password needs at least 8 characters, with a letter and a number.');
  let password;
  for (;;) {
    password = await askValid('New password: ', (v) => V.password(v, 'password', 'Password', { name: username }), true);
    const again = await ask('Type it again: ', true);
    if (again === password) break;
    console.log('  The two passwords are different. Try again.');
  }

  const recovery = newRecoveryCode();
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE staff SET username = ?, password_hash = ?, recovery_hash = ?, role = 'owner', active = 1,
      failed_logins = 0, locked_until = NULL WHERE id = ?`)
      .run(username, hashPin(password), hashPin(normCode(recovery)), st.id);
    db.prepare('DELETE FROM sessions WHERE staff_id = ?').run(st.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  console.log('\nDone. Sign in on the till with:');
  console.log(`  Username: ${username}`);
  console.log('  Password: the one you just typed');
  console.log(`\nNew recovery code: ${recovery}`);
  console.log('Write it down and keep it safe. Forgot password on the sign-in screen needs it.');
  console.log('The old recovery code no longer works, and this account is signed out on every device.');
  return 0;
}

main().then((code) => { rl.close(); process.exitCode = code; })
  .catch((e) => { console.error('\nSomething went wrong. Nothing was changed.\n' + e.message); rl.close(); process.exitCode = 1; });
