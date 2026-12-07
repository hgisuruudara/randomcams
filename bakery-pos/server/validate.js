'use strict';
// Input checks used before anything is written to the database.
// Each check returns the clean value or throws a ValidationError that
// names the field, so the app can point at the box that needs fixing.

class ValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.status = 400;
    this.field = field;
  }
}
const fail = (field, message) => { throw new ValidationError(field, message); };
const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
// Control characters (except tab) are never valid in names or notes.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;

function str(v, field, label, { required = false, min = 0, max = 100, pattern, patternMsg, multiline = false } = {}) {
  if (isBlank(v)) {
    if (required) fail(field, `${label} is required.`);
    return '';
  }
  if (typeof v !== 'string' && typeof v !== 'number') fail(field, `${label} must be text.`);
  const s = String(v).trim();
  if (s.length < min) fail(field, `${label} must be at least ${min} characters.`);
  if (s.length > max) fail(field, `${label} must be ${max} characters or fewer.`);
  if (CONTROL.test(multiline ? s.replace(/[\r\n]/g, '') : s)) fail(field, `${label} contains characters that are not allowed.`);
  if (pattern && !pattern.test(s)) fail(field, patternMsg || `${label} is not valid.`);
  return s;
}

function int(v, field, label, { required = true, min = -Infinity, max = Infinity } = {}) {
  if (isBlank(v)) {
    if (required) fail(field, `${label} is required.`);
    return null;
  }
  const n = typeof v === 'number' ? v : (/^-?\d+$/.test(String(v).trim()) ? Number(v) : NaN);
  if (!Number.isInteger(n)) fail(field, `${label} must be a whole number.`);
  if (n < min) fail(field, `${label} must be ${min} or more.`);
  if (n > max) fail(field, `${label} must be ${max} or less.`);
  return n;
}

function num(v, field, label, { required = true, min = -Infinity, max = Infinity, decimals = 2 } = {}) {
  if (isBlank(v)) {
    if (required) fail(field, `${label} is required.`);
    return null;
  }
  const n = typeof v === 'number' ? v : (/^-?\d+(\.\d+)?$/.test(String(v).trim()) ? Number(v) : NaN);
  if (!Number.isFinite(n)) fail(field, `${label} must be a number.`);
  if (n < min) fail(field, `${label} must be ${min} or more.`);
  if (n > max) fail(field, `${label} must be ${max} or less.`);
  const scaled = n * 10 ** decimals;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    fail(field, `${label} can have at most ${decimals} decimal places.`);
  }
  return n;
}

// Money arrives in cents (integers) from the app.
const MAX_MONEY = 10000000; // 100,000.00
function money(v, field, label, { required = true, min = 0, max = MAX_MONEY } = {}) {
  return int(v, field, label, { required, min, max });
}

function bool(v, field, label, { required = false } = {}) {
  if (v === undefined || v === null) {
    if (required) fail(field, `${label} is required.`);
    return false;
  }
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === 0) return v === 1;
  return fail(field, `${label} must be yes or no.`);
}

function oneOf(v, field, label, list, { required = true } = {}) {
  if (isBlank(v)) {
    if (required) fail(field, `${label} is required.`);
    return null;
  }
  if (!list.includes(v)) fail(field, `${label} must be one of: ${list.join(', ')}.`);
  return v;
}

function id(v, field, label, { required = true } = {}) {
  return int(v, field, label, { required, min: 1, max: 2 ** 31 });
}

function arr(v, field, label, { required = false, min = 0, max = 100 } = {}) {
  if (v === undefined || v === null) {
    if (required || min > 0) fail(field, `${label} is required.`);
    return [];
  }
  if (!Array.isArray(v)) fail(field, `${label} must be a list.`);
  if (v.length < min) fail(field, `${label} needs at least ${min}.`);
  if (v.length > max) fail(field, `${label} can have at most ${max}.`);
  return v;
}

function ids(v, field, label, opts = {}) {
  const list = arr(v, field, label, opts).map((x) => id(x, field, label));
  return [...new Set(list)];
}

function date(v, field, label, { required = true } = {}) {
  const s = str(v, field, label, { required, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMsg: `${label} must be a date (YYYY-MM-DD).` });
  if (s) {
    const d = new Date(s + 'T00:00:00Z');
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) fail(field, `${label} is not a real date.`);
  }
  return s;
}

function time(v, field, label) {
  return str(typeof v === 'string' ? v.toLowerCase() : v, field, label, { required: true, max: 5, pattern: /^([01]\d|2[0-3]):[0-5]\d$/, patternMsg: `${label} must be a time like 23:30.` });
}

function email(v, field, label, { required = false } = {}) {
  return str(typeof v === 'string' ? v.toLowerCase() : v, field, label, { required, max: 120, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, patternMsg: `${label} must be an email address like name@example.com.` });
}

function pin(v, field = 'pin', label = 'PIN') {
  const s = str(v, field, label, { required: true, max: 8, pattern: /^\d{4,8}$/, patternMsg: `${label} must be 4 to 8 digits.` });
  if (/^(\d)\1+$/.test(s) || '0123456789'.includes(s) || '9876543210'.includes(s)) {
    fail(field, `${label} is too easy to guess. Avoid repeated or sequential digits.`);
  }
  return s;
}

function username(v, field = 'username', label = 'Username') {
  return str(typeof v === 'string' ? v.toLowerCase() : v, field, label, {
    required: true, min: 3, max: 30, pattern: /^[a-z0-9][a-z0-9._-]*$/,
    patternMsg: `${label} can use lowercase letters, numbers, dots, dashes and underscores, and must start with a letter or number.`,
  }).toLowerCase();
}

function password(v, field = 'password', label = 'Password', { name } = {}) {
  if (typeof v !== 'string' || v.length === 0) fail(field, `${label} is required.`);
  if (v.length < 8) fail(field, `${label} must be at least 8 characters.`);
  if (v.length > 128) fail(field, `${label} must be 128 characters or fewer.`);
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) fail(field, `${label} must contain at least one letter and one number.`);
  if (name && v.toLowerCase().includes(String(name).toLowerCase())) fail(field, `${label} must not contain your username.`);
  return v;
}

// Strings in a list, each checked, no duplicates.
function strList(v, field, label, { max = 50, itemMax = 30, allowed } = {}) {
  const list = arr(v, field, label, { max }).map((x) => str(x, field, label, { required: true, max: itemMax }).toLowerCase());
  if (allowed) for (const x of list) if (!allowed.includes(x)) fail(field, `"${x}" is not in the ${label.toLowerCase()} list.`);
  return [...new Set(list)];
}

module.exports = {
  ValidationError, fail, str, int, num, money, bool, oneOf, id, ids, arr, date, time, email, pin, username, password, strList, MAX_MONEY,
};
