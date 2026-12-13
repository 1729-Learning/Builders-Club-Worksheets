'use strict';

// Password accounts end to end through lib/auth.js: sign-in, the forced change,
// sessions ending when the password changes, throttling, and the account files
// staying out of the class archive. Requests and responses are stubs; the
// signing, hashing and disk are real.
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'builders-pw-'));
const saved = { DATA_DIR: process.env.DATA_DIR, INSTRUCTOR_EMAILS: process.env.INSTRUCTOR_EMAILS };
process.env.DATA_DIR = dataDir;
process.env.INSTRUCTOR_EMAILS = 'guest@partner.example';
const store = require('../lib/store.js');
const accounts = require('../lib/accounts.js');
const auth = require('../lib/auth.js');
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
beforeEach(() => accounts._internal.failures.clear());

function res() {
  const r = { headers: {}, code: null, body: null };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  return r;
}
const sendJSON = (r, code, body) => { r.code = code; r.body = body; };
function cookieFrom(r) {
  const list = [].concat(r.headers['set-cookie'] || []);
  const c = list.map(s => s.split(';')[0]).filter(s => s.startsWith(auth.SESSION_COOKIE + '=')).pop();
  return c || null;
}
const req = (cookie, ip = '10.0.0.1') => ({ headers: cookie ? { cookie } : {}, socket: { remoteAddress: ip } });

async function signIn(email, password, ip) {
  const r = res();
  await auth.passwordLogin(req(null, ip), r, { email, password }, sendJSON);
  return { r, cookie: cookieFrom(r) };
}

test('one-time password signs in, as the instructor INSTRUCTOR_EMAILS names, and must be changed', async () => {
  const pw = await accounts.createOrReset({ email: 'Guest@Partner.example', name: 'Guest Person' });
  assert.match(pw, /^[\w]{4}-[\w]{4}-[\w]{4}-[\w]{4}$/);

  const { r, cookie } = await signIn('guest@partner.example', pw);
  assert.equal(r.code, 200);
  assert.equal(r.body.mustChangePassword, true);
  assert.ok(cookie);

  const user = auth.sessionFromRequest(req(cookie));
  assert.equal(user.email, 'guest@partner.example');
  assert.equal(user.role, 'instructor');
  assert.equal(user.src, 'password');
  assert.equal(user.mustChangePassword, true);
  assert.equal(store.readProfile(user.oid).name, 'Guest Person');

  // Everything but the password change is refused until it's done.
  const blocked = res();
  assert.equal(auth.requireSession(req(cookie), blocked, sendJSON), null);
  assert.equal(blocked.code, 403);
  assert.ok(auth.requireSession(req(cookie), res(), sendJSON, { allowPendingPassword: true }));

  const me = auth.mePayload(req(cookie), res());
  assert.equal(me.signIn, 'password');
  assert.equal(me.mustChangePassword, true);
});

test('wrong passwords and unknown emails get the same answer', async () => {
  const pw = await accounts.createOrReset({ email: 'same@partner.example' });
  const wrong = await signIn('same@partner.example', pw + 'x');
  const unknown = await signIn('nobody@partner.example', pw);
  assert.equal(wrong.r.code, 401);
  assert.equal(unknown.r.code, 401);
  assert.deepEqual(wrong.r.body, unknown.r.body);
  assert.equal(wrong.cookie, null);
});

test('changing the password ends every other session and lifts the block', async () => {
  const pw = await accounts.createOrReset({ email: 'change@partner.example' });
  const first = (await signIn('change@partner.example', pw)).cookie;
  const second = (await signIn('change@partner.example', pw, '10.0.0.2')).cookie;

  const bad = res();
  await auth.changePassword(req(first), bad, { current: 'not-it-at-all', next: 'a-new-password' }, sendJSON);
  assert.equal(bad.code, 400);
  const short = res();
  await auth.changePassword(req(first), short, { current: pw, next: 'short' }, sendJSON);
  assert.equal(short.code, 400);

  const ok = res();
  await auth.changePassword(req(first), ok, { current: pw, next: 'a-new-password' }, sendJSON);
  assert.equal(ok.code, 200);
  const renewed = cookieFrom(ok);
  const user = auth.sessionFromRequest(req(renewed));
  assert.ok(user);
  assert.equal(user.mustChangePassword, false);
  assert.ok(auth.requireSession(req(renewed), res(), sendJSON));

  assert.equal(auth.sessionFromRequest(req(first)), null, 'the tab that changed it got a new cookie');
  assert.equal(auth.sessionFromRequest(req(second)), null, 'other devices are signed out');
  assert.equal((await signIn('change@partner.example', pw)).r.code, 401);
  assert.equal((await signIn('change@partner.example', 'a-new-password')).r.code, 200);
});

test('a reset or a deleted account ends its sessions', async () => {
  const pw = await accounts.createOrReset({ email: 'gone@partner.example' });
  const cookie = (await signIn('gone@partner.example', pw)).cookie;
  assert.ok(auth.sessionFromRequest(req(cookie)));
  const oid = auth.sessionFromRequest(req(cookie)).oid;

  await accounts.createOrReset({ email: 'gone@partner.example', reset: true });
  assert.equal(auth.sessionFromRequest(req(cookie)), null);
  assert.equal(accounts.readAccount('gone@partner.example').oid, oid, 'a reset keeps their work');

  const pw2 = await accounts.createOrReset({ email: 'gone@partner.example', reset: true });
  const cookie2 = (await signIn('gone@partner.example', pw2)).cookie;
  fs.unlinkSync(accounts._internal.accountFile('gone@partner.example'));
  assert.equal(auth.sessionFromRequest(req(cookie2)), null);
});

test('creating an account twice needs --reset', async () => {
  await accounts.createOrReset({ email: 'twice@partner.example' });
  await assert.rejects(accounts.createOrReset({ email: 'twice@partner.example' }), /already has an account/);
  await assert.rejects(accounts.createOrReset({ email: 'never@partner.example', reset: true }), /no account/);
  await assert.rejects(accounts.createOrReset({ email: 'not an email' }), /valid email/);
});

test('repeated wrong guesses lock the account for a while, even against the right password', async () => {
  const pw = await accounts.createOrReset({ email: 'locked@partner.example' });
  for (let i = 0; i < 5; i++) await signIn('locked@partner.example', 'wrong-guess', '10.0.1.' + i);
  const { r, cookie } = await signIn('locked@partner.example', pw, '10.0.2.1');
  assert.equal(r.code, 429);
  assert.equal(cookie, null);
});

test('ALLOWED_EMAIL_DOMAINS gates Microsoft sign-ins, not invited password accounts', async () => {
  const pw = await accounts.createOrReset({ email: 'invited@partner.example' });
  const cookie = (await signIn('invited@partner.example', pw)).cookie;
  process.env.ALLOWED_EMAIL_DOMAINS = 'school.edu';
  try {
    assert.ok(auth.sessionFromRequest(req(cookie)));
    const ms = auth._internal.sign({ oid: '11111111-1111-4111-8111-111111111111', email: 'x@partner.example', iat: Date.now(), exp: Date.now() + 60000 });
    assert.equal(auth.sessionFromRequest(req(`${auth.SESSION_COOKIE}=${ms}`)), null);
  } finally {
    delete process.env.ALLOWED_EMAIL_DOMAINS;
  }
});

test('a Microsoft session cannot use the password change route', async () => {
  const ms = auth._internal.sign({ oid: '22222222-2222-4222-8222-222222222222', email: 'ms@school.edu', iat: Date.now(), exp: Date.now() + 60000 });
  const r = res();
  await auth.changePassword(req(`${auth.SESSION_COOKIE}=${ms}`), r, { current: 'x', next: 'whatever-long' }, sendJSON);
  assert.equal(r.code, 400);
});

test('password hashes never reach the class archive', async () => {
  await accounts.createOrReset({ email: 'archive@partner.example' });
  const pw = await accounts.createOrReset({ email: 'archive@partner.example', reset: true });
  await signIn('archive@partner.example', pw);
  const dump = JSON.stringify(store.exportArchive());
  assert.ok(dump.includes('archive@partner.example'), 'the profile is exported');
  assert.ok(!/"(hash|salt)"/.test(dump));
});

test('the sign-in page offers passwords only once an account exists', () => {
  assert.equal(auth.mePayload(req(null), res()).passwordLogin, true);
});

test('throttling keys on the address the proxy appended, not what the client claims', () => {
  const ip = auth._internal.clientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }, socket: {} });
  assert.equal(ip, '203.0.113.9');
});
