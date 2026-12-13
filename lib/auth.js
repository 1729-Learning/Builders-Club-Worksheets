'use strict';
/*
  Builders Club — signing students in with a Microsoft account.

  Multi-tenant by default: the app registration lives in whatever directory the
  instructor created it in, and students sign in with any Microsoft account —
  their school's, or a personal one. No other organization has to register,
  configure or approve anything. Setting MS_TENANT_ID narrows that to one
  directory for anyone who wants the stricter arrangement.

  The session is a signed cookie rather than a session store: the payload is
  {oid, name, email} plus timestamps, HMAC'd with SESSION_SECRET. Nothing about
  a student's identity lives on disk except the profile the roster reads.

  Google sign-in (lib/google.js) is a second way in, open to any Google account
  under the same ALLOWED_EMAIL_DOMAINS rule as Microsoft. Its cookie is the same
  one, marked src:'google'. A Gmail or Workspace address that already has work
  here, from Microsoft or a password account, signs in to that same work. Any
  other Google account is marked gu ("unverified address") and gets a workspace
  of its own and the student role, whatever its address says.

  Invited guests without a Microsoft account sign in with a password instead
  (lib/accounts.js). Their cookie is the same one, marked src:'password' and
  carrying the account's password version, so changing the password or
  deleting the account ends every session it had on the next request.

  The instructor flag is deliberately NOT in that cookie. Roles are recomputed
  from INSTRUCTOR_EMAILS on every request, so granting or revoking instructor
  access takes effect as soon as the process sees the new value (on Railway,
  after the redeploy a variable change needs) and a stale cookie can never
  hold it open.
*/

const crypto = require('crypto');
const store = require('./store.js');
const accounts = require('./accounts.js');
const google = require('./google.js');

const SESSION_COOKIE = 'bc_session';
const OAUTH_COOKIE = 'bc_oauth';
const GOOGLE_OAUTH_COOKIE = 'bc_goauth';
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 30);
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const REISSUE_AFTER_MS = 24 * 60 * 60 * 1000; // sliding window: refresh a day-old cookie
const OAUTH_TTL_MS = 10 * 60 * 1000;
const SCOPES = ['openid', 'profile', 'email'];

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

function publicBaseUrl(req) {
  const configured = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (configured) return configured;
  // Railway publishes the service's own domain, so a deploy gets https cookies
  // and a correct redirect URI without anyone setting PUBLIC_BASE_URL by hand.
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  const host = (req && req.headers && req.headers.host) || `localhost:${process.env.PORT || 4321}`;
  return `http://${host}`;
}

function redirectUri(req) { return publicBaseUrl(req) + '/auth/callback'; }
function googleRedirectUri(req) { return publicBaseUrl(req) + '/auth/google/callback'; }
function secureCookies() { return publicBaseUrl().startsWith('https:'); }

// A tenant is not required: without one the app is multi-tenant and any
// Microsoft account can sign in, which is the point.
const msalConfigured = () => !!(process.env.MS_CLIENT_ID && process.env.MS_CLIENT_SECRET);
// Either one is a real sign-in; password accounts alone are not, since nobody
// could create the instructor who hands them out.
const anySsoConfigured = () => msalConfigured() || google.configured();

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* `common` signs in work, school and personal Microsoft accounts alike, and is
   what makes this need nothing from anybody else's IT department. A tenant id
   or domain here instead restricts sign-in to that one directory. */
const tenantId = () => String(process.env.MS_TENANT_ID || '').trim() || 'common';
const isMultiTenant = () => ['common', 'organizations', 'consumers'].includes(tenantId().toLowerCase());

/* The `tid` claim is always a GUID, so it can only be compared when a GUID was
   configured. A domain-form tenant is still enforced by the authority itself,
   and a multi-tenant deployment has nothing to compare against by design. */
function tenantMatches(tid) {
  const configured = tenantId();
  if (!GUID_RE.test(configured)) return true;
  return String(tid || '').trim().toLowerCase() === configured.toLowerCase();
}

/* Multi-tenant means the sign-in page is open to every Microsoft account in the
   world, which is fine for who may knock but not always for who may come in:
   each new account gets its own worksheets and can spend the instructor's AI
   budget. An optional domain list closes that without involving anyone's IT —
   the instructor already knows what their students' email addresses look like.
   Empty (the default) lets anyone in, which is what an open club wants. */
function allowedDomains() {
  return String(process.env.ALLOWED_EMAIL_DOMAINS || '')
    .split(',').map(d => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
}

function emailAllowed(email) {
  const domains = allowedDomains();
  if (!domains.length) return true;
  const at = String(email || '').toLowerCase().lastIndexOf('@');
  if (at < 0) return false;
  const domain = String(email).toLowerCase().slice(at + 1);
  // A listed domain covers its subdomains, so one entry handles mail.school.edu.
  return domains.some(d => domain === d || domain.endsWith('.' + d));
}

/* Google follows the domain rule Microsoft sign-in does. An address Google
   doesn't vouch for can't prove its domain, so with a domain list in force it
   isn't let in at all; without one, nobody is being kept out. */
function googleEmailAllowed(email, trusted) {
  if (!trusted) return !allowedDomains().length;
  return emailAllowed(email);
}

/* An address on a Google account Google doesn't vouch for is a label, not an
   identity: it never makes anyone an instructor. */
function roleForProfile(profile) {
  const p = profile || {};
  return p.unverified ? 'student' : roleFor(p.email);
}

/* Dev sign-in exists so the app can be run locally without an Entra tenant. It
   is impossible to reach once real sign-in is configured, on any Railway
   deployment, or when NODE_ENV is production — a fake-login backdoor on a live
   student site would be a serious problem, so each condition stands alone. */
const ON_RAILWAY = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
const DEV_LOGIN_ENABLED = process.env.ALLOW_DEV_LOGIN === '1'
  && !process.env.MS_CLIENT_ID
  && !process.env.GOOGLE_CLIENT_ID
  && !IS_PRODUCTION
  && !ON_RAILWAY;

let sessionSecret = process.env.SESSION_SECRET || '';
if (!sessionSecret) {
  // Dev only (boot refuses to start in production without one): a per-boot
  // secret means restarting signs you out, which is fine locally.
  sessionSecret = crypto.randomBytes(32).toString('hex');
}

/* ---------------------------------------------------------------- signing */

const b64url = buf => Buffer.from(buf).toString('base64url');

function hmac(data) {
  return crypto.createHmac('sha256', sessionSecret).update(data).digest();
}

function sign(payload) {
  const body = b64url(JSON.stringify(payload));
  const head = 'v1.' + body;
  return head + '.' + b64url(hmac(head));
}

function verify(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const expected = hmac('v1.' + parts[1]);
  let given;
  try { given = Buffer.from(parts[2], 'base64url'); } catch { return null; }
  if (given.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
  if (!payload || typeof payload !== 'object') return null;
  if (!payload.exp || Date.now() > payload.exp) return null;
  return payload;
}

/* ---------------------------------------------------------------- cookies */

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const value = part.slice(i + 1).trim();
    // A stray cookie on this host with a bad %-escape would otherwise throw
    // URIError and take down sign-in itself, with nothing the student can do.
    let decoded;
    try { decoded = decodeURIComponent(value); } catch { decoded = value; }
    out[part.slice(0, i).trim()] = decoded;
  }
  return out;
}

const pending = new WeakMap(); // res -> [Set-Cookie strings]

function addCookie(res, str) {
  const list = pending.get(res) || [];
  list.push(str);
  pending.set(res, list);
  res.setHeader('Set-Cookie', list);
}

function setCookie(res, name, value, maxAgeMs) {
  const bits = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/', 'HttpOnly', 'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  if (secureCookies()) bits.push('Secure');
  addCookie(res, bits.join('; '));
}

function clearCookie(res, name) {
  const bits = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secureCookies()) bits.push('Secure');
  addCookie(res, bits.join('; '));
}

/* ---------------------------------------------------------------- roles */

function instructorEmails() {
  return String(process.env.INSTRUCTOR_EMAILS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function roleFor(email) {
  const e = String(email || '').toLowerCase();
  return e && instructorEmails().includes(e) ? 'instructor' : 'student';
}

/* ---------------------------------------------------------------- sessions */

function issueSession(res, { oid, name, email, src, pwv, unverifiedEmail }) {
  const now = Date.now();
  const payload = { oid, name, email, iat: now, exp: now + SESSION_MS };
  if (src === 'password') Object.assign(payload, { src, pwv });
  else if (src === 'google') Object.assign(payload, { src }, unverifiedEmail ? { gu: 1 } : {});
  setCookie(res, SESSION_COOKIE, sign(payload), SESSION_MS);
}

// The signed-in student, or null. Refreshes a day-old cookie so an active
// student is never logged out mid-semester.
function sessionFromRequest(req, res) {
  const payload = verify(parseCookies(req)[SESSION_COOKIE]);
  if (!payload || !store.isOid(payload.oid)) return null;
  const oid = String(payload.oid).toLowerCase();
  let mustChangePassword = false;
  if (payload.src === 'password') {
    // Read the account every time: a deleted account or a changed password
    // has to end this session now, not when the cookie runs out. Invited by
    // an instructor, so ALLOWED_EMAIL_DOMAINS (a gate on open sign-up) does
    // not apply.
    const acct = accounts.readAccount(payload.email);
    if (!acct || acct.oid !== oid || acct.pwv !== payload.pwv) return null;
    mustChangePassword = !!acct.mustChange;
  } else if (payload.src === 'google') {
    // Same reasoning as below: narrowing ALLOWED_EMAIL_DOMAINS, or removing
    // the Google client, ends these sessions on the next request.
    if (!google.configured() || !googleEmailAllowed(payload.email, !payload.gu)) return null;
  } else if (!emailAllowed(payload.email)) {
    // Re-checked per request, not just at sign-in: turning ALLOWED_EMAIL_DOMAINS
    // on, or narrowing it, has to evict the sessions it no longer covers rather
    // than leaving them renewing themselves for another month.
    return null;
  }
  const user = {
    oid,
    name: payload.name || '',
    email: payload.email || '',
    role: payload.gu ? 'student' : roleFor(payload.email),
    src: ['password', 'google'].includes(payload.src) ? payload.src : 'microsoft',
    pwv: payload.pwv,
    mustChangePassword,
    unverifiedEmail: !!payload.gu,
  };
  if (res && Date.now() - (payload.iat || 0) > REISSUE_AFTER_MS) issueSession(res, user);
  return user;
}

/* A password account still on its one-time password can do nothing but
   change it. Enforced here rather than trusted to the page. */
function requireSession(req, res, sendJSON, { allowPendingPassword = false } = {}) {
  const user = sessionFromRequest(req, res);
  if (!user) { sendJSON(res, 401, { error: 'unauthenticated' }); return null; }
  if (user.mustChangePassword && !allowPendingPassword) {
    sendJSON(res, 403, { error: 'password change required' });
    return null;
  }
  return user;
}

function requireInstructor(req, res, sendJSON) {
  const user = requireSession(req, res, sendJSON);
  if (!user) return null;
  if (user.role !== 'instructor') { sendJSON(res, 403, { error: 'forbidden' }); return null; }
  return user;
}

/* ---------------------------------------------------------------- CSRF

   The SPA is same-origin and sends no custom headers, so the check is on
   provenance rather than a token: browsers always attach Origin to a POST made
   with fetch, and Sec-Fetch-Site tells us when a request came from elsewhere.
   SameSite=Lax on the session cookie is the backstop. Requiring a JSON
   content-type instead would break the body-less reset call. */
function csrfOk(req) {
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try { originHost = new URL(origin).host; } catch { return false; }
    // Same-origin is the real test, and behind a proxy the Host header is what
    // the browser actually asked for — so a custom domain works without anyone
    // having configured PUBLIC_BASE_URL. An attacker's page carries their own
    // Origin, which cannot match.
    if (originHost === req.headers.host) return true;
    let expected = null;
    try { expected = new URL(publicBaseUrl(req)).host; } catch { /* unset */ }
    if (!expected || originHost !== expected) return false;
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site === 'cross-site') return false;
  return true;
}

/* ---------------------------------------------------------------- MSAL */

let _cca = null;

function msalClient() {
  if (!_cca) {
    const { ConfidentialClientApplication } = require('@azure/msal-node');
    _cca = new ConfidentialClientApplication({
      auth: {
        clientId: process.env.MS_CLIENT_ID,
        clientSecret: process.env.MS_CLIENT_SECRET,
        authority: 'https://login.microsoftonline.com/' + tenantId(),
      },
    });
  }
  return _cca;
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

async function beginLogin(req, res) {
  if (!msalConfigured()) return redirect(res, '/?auth=unconfigured');
  const nonce = crypto.randomBytes(16).toString('hex');
  setCookie(res, OAUTH_COOKIE, sign({ nonce, exp: Date.now() + OAUTH_TTL_MS }), OAUTH_TTL_MS);
  try {
    const url = await msalClient().getAuthCodeUrl({
      scopes: SCOPES,
      redirectUri: redirectUri(req),
      state: nonce,
      responseMode: 'query',
    });
    redirect(res, url);
  } catch (e) {
    console.error('[auth] could not build the sign-in URL:', e.message);
    redirect(res, '/?auth=failed');
  }
}

async function finishLogin(req, res, query) {
  if (!msalConfigured()) return redirect(res, '/?auth=unconfigured');

  if (query.get('error')) {
    const detail = query.get('error_description') || '';
    console.error('[auth] Microsoft returned an error:', query.get('error'), detail);
    // AADSTS65001 / 90094: this tenant requires an administrator to approve the
    // app. That student needs different advice from "try again", because trying
    // again will fail the same way until an admin acts — or they use a personal
    // account, which no admin controls.
    if (/AADSTS65001|AADSTS90094|consent_required|interaction_required/i.test(detail)) {
      return redirect(res, '/?auth=consent');
    }
    return redirect(res, '/?auth=failed');
  }

  // The state nonce must match the cookie we set moments ago — that is what
  // makes this callback ours and not a replay.
  const saved = verify(parseCookies(req)[OAUTH_COOKIE]);
  clearCookie(res, OAUTH_COOKIE);
  if (!saved || !query.get('state') || query.get('state') !== saved.nonce) {
    return redirect(res, '/?auth=expired');
  }

  const code = query.get('code');
  if (!code) return redirect(res, '/?auth=failed');

  let result;
  try {
    result = await msalClient().acquireTokenByCode({
      code, scopes: SCOPES, redirectUri: redirectUri(req),
    });
  } catch (e) {
    console.error('[auth] token exchange failed:', e.message);
    return redirect(res, '/?auth=failed');
  }

  const claims = (result && result.idTokenClaims) || {};
  // Only when a specific tenant was configured. Multi-tenant has nothing to
  // compare against, which is the whole point of running it that way.
  if (!tenantMatches(claims.tid)) {
    console.warn('[auth] rejected a sign-in from another tenant:', claims.tid);
    return redirect(res, '/?auth=tenant');
  }
  if (!store.isOid(claims.oid)) {
    console.error('[auth] sign-in had no usable object id');
    return redirect(res, '/?auth=failed');
  }

  /* Only `preferred_username`, never the `email` claim. Entra lets a tenant
     admin set `email` to any string at all, including somebody else's address,
     so trusting it here would let anyone with their own tenant mint themselves
     an instructor address (the nOAuth pattern). A UPN's domain has to be
     verified with Entra before it can be issued, and Microsoft verifies the
     address behind a personal account, so this one can carry the decision. */
  const email = String(claims.preferred_username || '').toLowerCase();
  if (!email.includes('@')) {
    console.error('[auth] sign-in returned no usable username claim');
    return redirect(res, '/?auth=failed');
  }
  if (!emailAllowed(email)) {
    console.warn('[auth] turned away an address outside ALLOWED_EMAIL_DOMAINS:', email);
    return redirect(res, '/?auth=domain');
  }

  const user = { oid: String(claims.oid).toLowerCase(), name: claims.name || email, email };
  store.upsertProfile(user);
  issueSession(res, user);
  console.log(`[auth] signed in ${email} (${roleFor(email)})`);
  redirect(res, '/');
}

/* ---------------------------------------------------------------- Google */

async function beginGoogleLogin(req, res) {
  if (!google.configured()) return redirect(res, '/?auth=unconfigured');
  const state = crypto.randomBytes(16).toString('hex');
  const nonce = crypto.randomBytes(16).toString('hex');
  const { verifier, challenge } = google.pkcePair();
  // Signed, so the callback knows these are the values it sent. The verifier is
  // only useful together with a code issued for this browser's challenge.
  setCookie(res, GOOGLE_OAUTH_COOKIE, sign({ state, nonce, verifier, exp: Date.now() + OAUTH_TTL_MS }), OAUTH_TTL_MS);
  redirect(res, google.authUrl({ redirectUri: googleRedirectUri(req), state, nonce, challenge }));
}

/* Someone who already has work here, under Microsoft or a password account,
   should find it when they sign in with Google at the same address rather than
   an empty worksheet. Only for an address Google is the authority for (see
   lib/google.js), which identifies the same person; anything else would let a
   Google account made with somebody's address open their work. A password
   account wins, because an instructor named it; then the profile most
   recently used. */
function accountForGoogleUser({ sub, email, name, trusted }) {
  const acct = trusted ? accounts.readAccount(email) : null;
  const oid = (acct && acct.oid) || (trusted && store.findOidByEmail(email)) || google.oidForSub(sub);
  // A name already on file (a profile, or the one the instructor gave a
  // password account) is kept; Google's only names someone new.
  const prev = store.studentExists(oid) ? store.readProfile(oid) : {};
  return { oid, name: prev.name || (acct && acct.name) || name };
}

async function finishGoogleLogin(req, res, query, fetchImpl) {
  if (!google.configured()) return redirect(res, '/?auth=unconfigured');

  const saved = verify(parseCookies(req)[GOOGLE_OAUTH_COOKIE]);
  clearCookie(res, GOOGLE_OAUTH_COOKIE);

  if (query.get('error')) {
    console.error('[auth] Google returned an error:', query.get('error'), query.get('error_description') || '');
    return redirect(res, '/?auth=failed');
  }
  if (!saved || !query.get('state') || query.get('state') !== saved.state) {
    return redirect(res, '/?auth=expired');
  }
  const code = query.get('code');
  if (!code) return redirect(res, '/?auth=failed');

  let who;
  try {
    const idToken = await google.exchangeCode({ code, redirectUri: googleRedirectUri(req), verifier: saved.verifier }, fetchImpl);
    who = google.checkIdToken(idToken, { nonce: saved.nonce });
  } catch (e) {
    console.error('[auth] Google sign-in failed:', e.message);
    return redirect(res, '/?auth=failed');
  }

  if (!googleEmailAllowed(who.email, who.trusted)) {
    console.warn(`[auth] turned away a Google sign-in outside ALLOWED_EMAIL_DOMAINS: ${who.email}${who.trusted ? '' : ' (address not verified by Google)'}`);
    return redirect(res, '/?auth=domain');
  }

  const user = { ...accountForGoogleUser(who), email: who.email, src: 'google', unverifiedEmail: !who.trusted };
  store.upsertProfile({ ...user, unverified: !who.trusted });
  issueSession(res, user);
  const role = who.trusted ? roleFor(who.email) : 'student';
  console.log(`[auth] Google sign-in ${who.email} (${role}${who.trusted ? '' : ', address not verified by Google'})`);
  redirect(res, '/');
}

/* ---------------------------------------------------------------- passwords */

/* Behind Railway's proxy the socket is the proxy, so the client is in
   X-Forwarded-For. The LAST entry is the one the proxy itself appended; earlier
   ones are whatever the client claimed, so they can't be trusted to throttle. */
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : String((req.socket && req.socket.remoteAddress) || '');
}

/* JSON rather than a redirect, so a wrong password keeps what was typed. */
async function passwordLogin(req, res, body, sendJSON) {
  const email = accounts.normalizeEmail(body && body.email);
  const password = String((body && body.password) || '');
  if (!email || !password) return sendJSON(res, 400, { error: 'Enter your email and password.' });
  const ip = clientIp(req);
  if (accounts.throttled('email', email) || accounts.throttled('ip', ip)) {
    return sendJSON(res, 429, { error: 'Too many tries. Wait 15 minutes, then try again.' });
  }
  const acct = password.length <= 1000 ? await accounts.authenticate(email, password) : null;
  if (!acct) {
    accounts.noteFailure('email', email);
    accounts.noteFailure('ip', ip);
    console.warn(`[auth] failed password sign-in for ${email}`);
    return sendJSON(res, 401, { error: 'That email and password don\u2019t match.' });
  }
  accounts.clearFailures('email', email);
  const user = { oid: acct.oid, name: acct.name, email: acct.email, src: 'password', pwv: acct.pwv };
  store.upsertProfile(user);
  issueSession(res, user);
  console.log(`[auth] password sign-in ${email} (${roleFor(email)})`);
  return sendJSON(res, 200, { ok: true, mustChangePassword: !!acct.mustChange });
}

async function changePassword(req, res, body, sendJSON) {
  const user = requireSession(req, res, sendJSON, { allowPendingPassword: true });
  if (!user) return;
  if (user.src !== 'password') {
    const via = user.src === 'google' ? 'Google' : 'Microsoft';
    return sendJSON(res, 400, { error: `You signed in with ${via}, so there is no password to change here.` });
  }
  if (accounts.throttled('email', user.email)) {
    return sendJSON(res, 429, { error: 'Too many tries. Wait 15 minutes, then try again.' });
  }
  const result = await accounts.changePassword(user.email, (body || {}).current, (body || {}).next);
  if (!result.ok) {
    if (/current password/.test(result.error)) accounts.noteFailure('email', user.email);
    return sendJSON(res, 400, { error: result.error });
  }
  // Every other session just ended with the old password version; keep this one.
  issueSession(res, { ...user, pwv: result.account.pwv });
  console.log(`[auth] ${user.email} changed their password`);
  return sendJSON(res, 200, { ok: true });
}

/* Local development only: a fake sign-in so the app runs without an app
   registration. `?as=<name>` gives each name its own stable student. */
function devLogin(req, res, query) {
  if (!DEV_LOGIN_ENABLED) { res.writeHead(404); return res.end('not found'); }
  const slug = String(query.get('as') || 'student').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'student';
  const hash = crypto.createHash('sha256').update(slug).digest('hex').slice(0, 12);
  const user = {
    oid: `00000000-0000-4000-8000-${hash}`,
    name: slug.replace(/(^|-)(\w)/g, (_, a, b) => (a ? ' ' : '') + b.toUpperCase()),
    email: `${slug}@dev.local`,
  };
  store.upsertProfile(user);
  issueSession(res, user);
  console.log(`[auth] dev sign-in as ${user.email} (${roleFor(user.email)})`);
  redirect(res, '/');
}

function logout(req, res) {
  clearCookie(res, SESSION_COOKIE);
  redirect(res, '/');
}

function mePayload(req, res) {
  const user = sessionFromRequest(req, res);
  if (!user) {
    return {
      authenticated: false,
      loginUrl: '/auth/login',
      microsoft: msalConfigured(),
      google: google.configured(),
      devLogin: DEV_LOGIN_ENABLED,
      configured: anySsoConfigured(),
      // Offered only once an instructor has created a password account, so a
      // class that never uses one never sees a password box it can't use.
      passwordLogin: accounts.count() > 0,
    };
  }
  return {
    authenticated: true, oid: user.oid, name: user.name, email: user.email, role: user.role,
    signIn: user.src, mustChangePassword: user.mustChangePassword,
  };
}

/* ---------------------------------------------------------------- boot checks */

function validateAuthEnvOrExit() {
  const problems = [];

  if (anySsoConfigured()) {
    if (!process.env.SESSION_SECRET) {
      problems.push('SESSION_SECRET is required. Generate one with:  openssl rand -hex 32');
    }
    if (!process.env.PUBLIC_BASE_URL && !process.env.RAILWAY_PUBLIC_DOMAIN) {
      problems.push('PUBLIC_BASE_URL is required — it builds the redirect URIs registered on your apps.');
    }
  } else if (!DEV_LOGIN_ENABLED) {
    problems.push('Microsoft sign-in is not configured. Set these:');
    problems.push('');
    problems.push('       MS_CLIENT_ID        Application (client) ID from your app registration');
    problems.push('       MS_CLIENT_SECRET    the secret VALUE, not the secret ID');
    problems.push('       SESSION_SECRET      openssl rand -hex 32');
    problems.push('       INSTRUCTOR_EMAILS   your own email, so you get the student roster');
    problems.push('');
    problems.push('     Paste values raw, with no surrounding quotes.');
    problems.push('     MS_TENANT_ID is optional: leave it unset and any Microsoft account can');
    problems.push('     sign in, which needs nothing from anyone else\u2019s IT department.');
    problems.push('     Google sign-in (GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET) also counts.');
    problems.push('     For local development only, start with ALLOW_DEV_LOGIN=1 instead.');
    problems.push('');
    // "I set it and it still crashes" is nearly always the variables landing on
    // another service or environment, so show what this process can actually
    // see rather than leaving them to guess.
    const seen = ['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'SESSION_SECRET', 'INSTRUCTOR_EMAILS']
      .map(k => `${k}=${process.env[k] ? 'set' : 'MISSING'}`);
    problems.push('  What this server can see right now:');
    problems.push('       ' + seen.join('  '));
    problems.push('  All MISSING? The variables are on a different service or environment than this one.');
  }

  if (problems.length) {
    console.error('\n  Builders Club worksheets cannot start:\n');
    // Already-indented and blank lines are layout, not bullets.
    for (const p of problems) console.error(p === '' || p.startsWith(' ') ? p : '  • ' + p);
    console.error('\n  See .env.example for every setting.\n');
    process.exit(1);
  }

  if (!!process.env.GOOGLE_CLIENT_ID !== !!process.env.GOOGLE_CLIENT_SECRET) {
    console.warn('  [warn] Google sign-in needs both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET; it is off until both are set.');
  }

  if (anySsoConfigured() && !process.env.INSTRUCTOR_EMAILS) {
    console.warn('  [warn] INSTRUCTOR_EMAILS is empty — nobody can open the student roster.');
  }

  // Open by design, but the bill is real: say so once at boot rather than
  // letting it be discovered on an invoice.
  if (msalConfigured() && isMultiTenant() && !allowedDomains().length) {
    console.warn('  [warn] Anyone with a Microsoft account can sign in and use the AI reviewer.');
    console.warn('         Set ALLOWED_EMAIL_DOMAINS (e.g. yourschool.edu) to limit who can.');
  }

  if (google.configured() && !allowedDomains().length) {
    console.warn('  [warn] Anyone with a Google account can sign in and use the AI reviewer.');
    console.warn('         Set ALLOWED_EMAIL_DOMAINS (e.g. yourschool.edu) to limit who can.');
  }

  // A domain list that excludes the instructor locks them out of their own site,
  // and the symptom (sign-in bounces) does not point at the cause.
  const lockedOut = instructorEmails().filter(e => !emailAllowed(e));
  if (lockedOut.length) {
    console.warn(`  [warn] ALLOWED_EMAIL_DOMAINS excludes ${lockedOut.join(', ')} — that instructor cannot sign in.`);
  }
}

function describeSignIn() {
  const n = accounts.count();
  const pw = n ? ` + ${n} password account${n === 1 ? '' : 's'}` : '';
  return [describeMain(), describeGoogle()].filter(Boolean).join(' + ') + pw;
}

function describeGoogle() {
  if (!google.configured()) return '';
  const who = allowedDomains().length ? `limited to ${allowedDomains().join(', ')}` : 'any Google account';
  return `Google — ${who} (${publicBaseUrl()}/auth/google/callback)`;
}

function describeMain() {
  if (DEV_LOGIN_ENABLED) return 'DEV LOGIN ONLY — /auth/dev';
  if (!msalConfigured()) return google.configured() ? '' : 'none';
  const audience = isMultiTenant()
    ? (tenantId().toLowerCase() === 'consumers' ? 'personal Microsoft accounts' : 'any Microsoft account')
    : `tenant ${tenantId()} only`;
  const gate = allowedDomains().length ? `, limited to ${allowedDomains().join(', ')}` : '';
  return `Microsoft — ${audience}${gate} (${publicBaseUrl()}/auth/callback)`;
}

module.exports = {
  DEV_LOGIN_ENABLED, SESSION_COOKIE,
  msalConfigured, publicBaseUrl, describeSignIn,
  roleFor, roleForProfile, sessionFromRequest, requireSession, requireInstructor,
  csrfOk, beginLogin, finishLogin, beginGoogleLogin, finishGoogleLogin, devLogin, logout, mePayload,
  passwordLogin, changePassword,
  validateAuthEnvOrExit,
  _internal: { sign, verify, parseCookies, tenantId, isMultiTenant, emailAllowed, allowedDomains, clientIp, googleEmailAllowed, GOOGLE_OAUTH_COOKIE },
};
