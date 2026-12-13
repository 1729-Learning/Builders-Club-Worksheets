'use strict';

// Google sign-in end to end through lib/auth.js: the redirect, the callback
// with Google's token endpoint stubbed, the ID-token checks, who gets in, and
// landing on work that already exists under the same address — only when it is
// an address Google vouches for.
// Signing, the session cookie and the disk are real.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'builders-google-'));
const KEYS = ['DATA_DIR', 'INSTRUCTOR_EMAILS', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ALLOWED_EMAIL_DOMAINS', 'PUBLIC_BASE_URL'];
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  INSTRUCTOR_EMAILS: 'mentor@partner.example',
  GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'shh',
  PUBLIC_BASE_URL: 'https://worksheets.example',
});
delete process.env.ALLOWED_EMAIL_DOMAINS;
const store = require('../lib/store.js');
const accounts = require('../lib/accounts.js');
const google = require('../lib/google.js');
const auth = require('../lib/auth.js');
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/* ---------------------------------------------------------------- stubs */

function res() {
  const r = { headers: {}, code: null, location: null };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.writeHead = (code, h = {}) => { r.code = code; r.location = h.Location || null; };
  r.end = () => {};
  return r;
}
const cookiesFrom = r => [].concat(r.headers['set-cookie'] || []).map(s => s.split(';')[0]).filter(s => !s.endsWith('='));
const req = cookies => ({ headers: cookies && cookies.length ? { cookie: cookies.join('; ') } : {}, socket: {} });

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = claims => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;

function claimsFor(over = {}) {
  return {
    iss: 'https://accounts.google.com',
    aud: process.env.GOOGLE_CLIENT_ID,
    sub: '1098765',
    email: 'mentor@partner.example',
    email_verified: true,
    hd: 'partner.example',
    name: 'Mentor Person',
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...over,
  };
}

/* Runs the whole round trip: /auth/google, then Google's redirect back, with
   the token endpoint answering `claims` (plus the nonce Google would echo). */
async function signInWithGoogle(over = {}, { tamperState = false } = {}) {
  const r1 = res();
  await auth.beginGoogleLogin(req(), r1);
  const sent = new URL(r1.location);
  const state = sent.searchParams.get('state');
  const nonce = sent.searchParams.get('nonce');
  const challenge = sent.searchParams.get('code_challenge');

  let tokenRequest = null;
  const fetchStub = async (url, init) => {
    tokenRequest = { url, body: new URLSearchParams(init.body) };
    return { ok: true, status: 200, json: async () => ({ id_token: jwt(claimsFor({ nonce, ...over })) }) };
  };
  const r2 = res();
  const q = new URLSearchParams({ code: 'the-code', state: tamperState ? 'other' : state });
  await auth.finishGoogleLogin(req(cookiesFrom(r1)), r2, q, fetchStub);
  const session = cookiesFrom(r2).find(c => c.startsWith(auth.SESSION_COOKIE + '='));
  return { start: sent, challenge, tokenRequest, r: r2, session, user: session ? auth.sessionFromRequest(req([session])) : null };
}

/* ---------------------------------------------------------------- the flow */

test('the redirect to Google carries state, nonce and an S256 PKCE challenge', async () => {
  const r = res();
  await auth.beginGoogleLogin(req(), r);
  const u = new URL(r.location);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('client_id'), process.env.GOOGLE_CLIENT_ID);
  assert.equal(u.searchParams.get('redirect_uri'), 'https://worksheets.example/auth/google/callback');
  assert.equal(u.searchParams.get('scope'), 'openid email profile');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  for (const k of ['state', 'nonce', 'code_challenge']) assert.ok(u.searchParams.get(k), k);
});

test('a Workspace address signs in, as the instructor INSTRUCTOR_EMAILS names', async () => {
  const { r, user, tokenRequest, challenge } = await signInWithGoogle();
  assert.equal(r.location, '/');
  assert.equal(user.email, 'mentor@partner.example');
  assert.equal(user.src, 'google');
  assert.equal(user.role, 'instructor');
  assert.equal(user.mustChangePassword, false);
  assert.equal(user.oid, google.oidForSub('1098765'));
  assert.equal(store.readProfile(user.oid).name, 'Mentor Person');
  // The verifier sent to the token endpoint is the one behind the challenge.
  assert.equal(tokenRequest.url, google._internal.TOKEN_ENDPOINT);
  const v = tokenRequest.body.get('code_verifier');
  assert.equal(crypto.createHash('sha256').update(v).digest('base64url'), challenge);
  assert.equal(tokenRequest.body.get('client_secret'), 'shh');
  assert.equal(auth.mePayload(req([])).google, true);
});

test('the same Google account lands on the same oid every time', async () => {
  const a = await signInWithGoogle();
  const b = await signInWithGoogle();
  assert.equal(a.user.oid, b.user.oid);
  assert.ok(store.isOid(google.oidForSub('anything')));
  assert.notEqual(google.oidForSub('1'), google.oidForSub('2'));
});

test('an address with a password account signs in to that account, with no password change forced', async () => {
  await accounts.createOrReset({ email: 'someone@gmail.com', name: 'Invited Guest' });
  const acct = accounts.readAccount('someone@gmail.com');
  assert.equal(acct.mustChange, true);
  const { user } = await signInWithGoogle({ sub: '555', email: 'someone@gmail.com', hd: undefined, name: 'Google Name' });
  assert.equal(user.oid, acct.oid);
  assert.equal(user.src, 'google');
  assert.equal(user.mustChangePassword, false);
  assert.equal(store.readProfile(acct.oid).name, 'Invited Guest', 'a name already on file is kept');
});

test('an address with existing Microsoft work signs in to that work', async () => {
  const msOid = '11111111-2222-4333-8444-555555555555';
  store.upsertProfile({ oid: msOid, name: 'Linked Student', email: 'linked@school.example' });
  const { user } = await signInWithGoogle({ sub: '777', email: 'linked@school.example', hd: 'school.example' });
  assert.equal(user.oid, msOid);
});

/* ---------------------------------------------------------------- who is turned away */

test('any Google account signs in, including one that is new here', async () => {
  const { r, user } = await signInWithGoogle({ sub: '888', email: 'stranger@gmail.com', hd: undefined, name: 'New Person' });
  assert.equal(r.location, '/');
  assert.equal(user.oid, google.oidForSub('888'));
  assert.equal(user.role, 'student');
  assert.equal(store.readProfile(user.oid).name, 'New Person');
});

test('a callback whose state is not ours is refused', async () => {
  const { r, session } = await signInWithGoogle({}, { tamperState: true });
  assert.equal(r.location, '/?auth=expired');
  assert.equal(session, undefined);
});

/* A consumer Google account can be registered with any outside address, so
   that address is shown but never trusted: someone who made a Google account
   with an instructor's or a student's address must get neither their role nor
   their work. */
test('an outside address Google does not vouch for signs in to its own workspace, as a student', async () => {
  const msOid = '22222222-3333-4444-8555-666666666666';
  store.upsertProfile({ oid: msOid, name: 'Real Owner', email: 'owner@school.example' });
  const asOwner = await signInWithGoogle({ sub: '4242', email: 'owner@school.example', hd: undefined });
  assert.equal(asOwner.r.location, '/');
  assert.notEqual(asOwner.user.oid, msOid, 'not linked to the real owner\'s work');
  assert.equal(asOwner.user.oid, google.oidForSub('4242'));
  assert.equal(asOwner.user.unverifiedEmail, true);
  assert.equal(store.readProfile(asOwner.user.oid).unverified, true);

  const asInstructor = await signInWithGoogle({ sub: '4343', email: 'mentor@partner.example', hd: undefined });
  assert.equal(asInstructor.user.role, 'student', 'INSTRUCTOR_EMAILS does not apply');
  assert.equal(auth.roleForProfile(store.readProfile(asInstructor.user.oid)), 'student', 'stays on the roster');

  // Nor does it become the account a later, trusted sign-in links to.
  assert.equal(store.findOidByEmail('owner@school.example'), msOid);
  const fresh = await signInWithGoogle({ sub: '4444', email: 'nobody-else@gmail.com', hd: undefined });
  assert.equal(fresh.user.unverifiedEmail, false);
});

test('an unverified email is treated the same as an outside address', async () => {
  const { user } = await signInWithGoogle({ sub: '5151', email: 'mentor@partner.example', email_verified: false });
  assert.equal(user.role, 'student');
  assert.equal(user.oid, google.oidForSub('5151'));
});

test('ALLOWED_EMAIL_DOMAINS applies to Google, and turns away addresses Google cannot vouch for', async () => {
  process.env.ALLOWED_EMAIL_DOMAINS = 'partner.example';
  try {
    assert.equal((await signInWithGoogle()).r.location, '/', 'a Workspace address in the domain');
    assert.equal((await signInWithGoogle({ sub: '6', email: 'x@gmail.com', hd: undefined })).r.location, '/?auth=domain');
    // Claims the domain but Google isn't its mail host, so it proves nothing.
    assert.equal((await signInWithGoogle({ sub: '7', email: 'mentor@partner.example', hd: undefined })).r.location, '/?auth=domain');
  } finally { delete process.env.ALLOWED_EMAIL_DOMAINS; }
});

test('narrowing ALLOWED_EMAIL_DOMAINS ends Google sessions it no longer covers', async () => {
  const { session } = await signInWithGoogle({ sub: '8', email: 'someone@gmail.com', hd: undefined });
  const unverified = await signInWithGoogle({ sub: '9', email: 'a@partner.example', hd: undefined });
  assert.ok(auth.sessionFromRequest(req([session])));
  process.env.ALLOWED_EMAIL_DOMAINS = 'partner.example';
  try {
    assert.equal(auth.sessionFromRequest(req([session])), null);
    assert.equal(auth.sessionFromRequest(req([unverified.session])), null);
  } finally { delete process.env.ALLOWED_EMAIL_DOMAINS; }
});

/* ---------------------------------------------------------------- the ID token */

test('checkIdToken refuses a token for another client, issuer, nonce, or past its expiry', () => {
  const nonce = 'n1';
  const ok = jwt(claimsFor({ nonce }));
  assert.equal(google.checkIdToken(ok, { nonce }).email, 'mentor@partner.example');
  assert.equal(google.checkIdToken(ok, { nonce }).trusted, true);
  for (const over of [{ email_verified: false }, { hd: 'other.example' }, { hd: undefined }]) {
    assert.equal(google.checkIdToken(jwt(claimsFor({ nonce, ...over })), { nonce }).trusted, false, JSON.stringify(over));
  }
  assert.equal(google.checkIdToken(jwt(claimsFor({ nonce, email: 'a@gmail.com', hd: undefined })), { nonce }).trusted, true);
  const bad = [
    [{ aud: 'someone-else' }, /another client/],
    [{ iss: 'https://evil.example' }, /issuer/],
    [{ nonce: 'n2' }, /nonce/],
    [{ exp: Math.floor(Date.now() / 1000) - 3600 }, /expired/],
    [{ sub: undefined }, /no sub/],
    [{ email: undefined }, /no email/],
  ];
  for (const [over, why] of bad) {
    assert.throws(() => google.checkIdToken(jwt(claimsFor({ nonce, ...over })), { nonce }), why, JSON.stringify(over));
  }
  assert.throws(() => google.checkIdToken('not-a-jwt', { nonce }), /not a JWT/);
});

test('a Google sign-in has no password to change', async () => {
  const { session } = await signInWithGoogle();
  const r = res();
  let out;
  await auth.changePassword(Object.assign(req([session]), {}), r, { current: 'x', next: 'y'.repeat(12) }, (_, code, body) => { out = { code, body }; });
  assert.equal(out.code, 400);
  assert.match(out.body.error, /Google/);
});
