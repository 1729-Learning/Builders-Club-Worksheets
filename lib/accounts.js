'use strict';
/*
  Builders Club — password accounts.

  For the occasional guest who has no Microsoft account: a collaborator, a
  visiting teacher. Invitation only. There is no sign-up page; an instructor
  creates each account on the server with scripts/add-password-user.js, which
  prints a one-time password that must be changed at first sign-in.

  One file per account under DATA_DIR/accounts/, named by a hash of the email so
  no user-supplied text ever becomes a path. Deliberately outside students/:
  the class archive exports that folder, and password hashes have no business
  in a file an instructor downloads and keeps on a laptop.

  The username is the email address. Roles come from INSTRUCTOR_EMAILS exactly
  as they do for Microsoft sign-ins, so nothing else needs to know how somebody
  signed in.
*/

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const store = require('./store.js');

const scrypt = promisify(crypto.scrypt);
const ACCOUNTS_DIR = path.join(store.DATA_DIR, 'accounts');
const KEY_LEN = 64;
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;

function normalizeEmail(email) { return String(email || '').trim().toLowerCase(); }

function validEmail(email) {
  const e = normalizeEmail(email);
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

function accountFile(email) {
  const id = crypto.createHash('sha256').update(normalizeEmail(email)).digest('hex');
  return path.join(ACCOUNTS_DIR, id + '.json');
}

function readAccount(email) {
  if (!validEmail(email)) return null;
  try {
    const acct = JSON.parse(fs.readFileSync(accountFile(email), 'utf8'));
    return acct && acct.email === normalizeEmail(email) && store.isOid(acct.oid) ? acct : null;
  } catch { return null; }
}

function writeAccount(acct) {
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
  const file = accountFile(acct.email);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(acct, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function count() {
  try { return fs.readdirSync(ACCOUNTS_DIR).filter(f => /^[0-9a-f]{64}\.json$/.test(f)).length; } catch { return 0; }
}

/* ---------------------------------------------------------------- hashing */

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const key = await scrypt(String(password), salt, KEY_LEN);
  return { salt, hash: key.toString('hex') };
}

async function passwordMatches(acct, password) {
  const { hash } = await hashPassword(password, acct.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(String(acct.hash || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Spent on an unknown email so its answer takes as long as a wrong password's.
const DUMMY = { salt: '0'.repeat(32), hash: '0'.repeat(KEY_LEN * 2) };

/* Readable one-time passwords: no 0/O or 1/l/I to misread when it's passed on. */
function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const groups = [];
  for (let g = 0; g < 4; g++) {
    let s = '';
    for (let i = 0; i < 4; i++) s += alphabet[crypto.randomInt(alphabet.length)];
    groups.push(s);
  }
  return groups.join('-');
}

function passwordProblem(password) {
  const p = String(password || '');
  if (p.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (p.length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters.`;
  return null;
}

/* ---------------------------------------------------------------- accounts */

/* Creates the account, or with reset gives an existing one a new one-time
   password (and signs out every session it had). Returns that password. */
async function createOrReset({ email, name, reset = false }) {
  const e = normalizeEmail(email);
  if (!validEmail(e)) throw new Error('That is not a valid email address.');
  const prev = readAccount(e);
  if (prev && !reset) throw new Error(`${e} already has an account. Pass --reset to give it a new one-time password.`);
  if (!prev && reset) throw new Error(`${e} has no account to reset.`);
  const password = generatePassword();
  const now = Date.now();
  writeAccount({
    email: e,
    name: String(name || (prev && prev.name) || e).slice(0, 200),
    oid: prev ? prev.oid : crypto.randomUUID(),
    ...(await hashPassword(password)),
    mustChange: true,
    pwv: prev ? (prev.pwv || 0) + 1 : 1,
    createdAt: prev ? prev.createdAt : now,
    updatedAt: now,
  });
  return password;
}

/* The account if the password is right, otherwise null — the same null, after
   the same amount of work, whether the email or the password was wrong. */
async function authenticate(email, password) {
  const acct = readAccount(email);
  const ok = await passwordMatches(acct || DUMMY, password);
  return acct && ok ? acct : null;
}

async function changePassword(email, current, next) {
  const acct = readAccount(email);
  if (!acct) return { ok: false, error: 'This account no longer exists.' };
  if (!(await passwordMatches(acct, current))) return { ok: false, error: 'Your current password isn’t right.' };
  const problem = passwordProblem(next);
  if (problem) return { ok: false, error: problem };
  if (String(next) === String(current)) return { ok: false, error: 'Choose a password different from the current one.' };
  const updated = {
    ...acct,
    ...(await hashPassword(next)),
    mustChange: false,
    pwv: (acct.pwv || 0) + 1, // every other session signs out
    updatedAt: Date.now(),
  };
  writeAccount(updated);
  return { ok: true, account: updated };
}

/* ---------------------------------------------------------------- throttling

   In memory, which is enough for one replica: a few guesses per account per
   quarter hour, and a looser ceiling per address so one client can't walk a
   list of accounts. A restart forgets it, which costs an attacker a redeploy. */

const WINDOW_MS = 15 * 60 * 1000;
const LIMITS = { email: 5, ip: 30 };
const failures = new Map(); // key -> { n, until }

function throttled(kind, key) {
  const f = failures.get(kind + ':' + key);
  if (!f) return false;
  if (Date.now() > f.until) { failures.delete(kind + ':' + key); return false; }
  return f.n >= LIMITS[kind];
}

function noteFailure(kind, key) {
  const k = kind + ':' + key;
  const f = failures.get(k);
  if (!f || Date.now() > f.until) failures.set(k, { n: 1, until: Date.now() + WINDOW_MS });
  else f.n++;
  if (failures.size > 10000) failures.clear(); // a flood must not eat the heap
}

function clearFailures(kind, key) { failures.delete(kind + ':' + key); }

module.exports = {
  MIN_PASSWORD,
  normalizeEmail, validEmail, readAccount, count,
  createOrReset, authenticate, changePassword, passwordProblem,
  throttled, noteFailure, clearFailures,
  _internal: { ACCOUNTS_DIR, accountFile, generatePassword, failures },
};
