'use strict';
/*
  Builders Club — the Google half of sign-in, as plain OpenID Connect.

  No SDK: the authorization-code flow is three small steps, and the one that
  matters for safety (checking the ID token) is easier to read here than to
  trust inside a dependency.

    1. authUrl()      sends the browser to Google with state, nonce and a PKCE
                      challenge.
    2. exchangeCode() swaps the code for tokens at Google's token endpoint,
                      authenticated with the client secret and the PKCE verifier.
    3. checkIdToken() validates what came back.

  The ID token's signature is not checked against Google's keys, and that is the
  OIDC spec's own allowance (Core §3.1.3.7, point 6): the token came straight
  from Google's token endpoint over TLS, in answer to a request authenticated
  with our client secret, so nothing between us could have forged it. Issuer,
  audience, expiry and nonce are still checked.

  Identity: Google's `sub` is a stable number, not a GUID, and the rest of the
  app keys everything by a GUID-shaped `oid`. oidForSub() derives one from it
  deterministically, so the same Google account always lands on the same folder
  without a lookup table.
*/

const crypto = require('crypto');

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const SCOPES = 'openid email profile';
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const configured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

/* ---------------------------------------------------------------- PKCE */

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function authUrl({ redirectUri, state, nonce, challenge }) {
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    // Someone signed in to a personal and a work Google account at once should
    // get to choose, not be signed in silently with whichever was first.
    prompt: 'select_account',
  });
  return `${AUTH_ENDPOINT}?${q}`;
}

/* ---------------------------------------------------------------- token exchange */

// fetch is a parameter so tests can stand in for Google.
async function exchangeCode({ code, redirectUri, verifier }, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  let body = {};
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`token endpoint said ${res.status} ${body.error || ''} ${body.error_description || ''}`.trim());
  if (!body.id_token) throw new Error('token endpoint returned no id_token');
  return body.id_token;
}

/* ---------------------------------------------------------------- the ID token */

function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) return null;
  try { return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
}

/* Returns { sub, email, name } or throws with the reason. */
function checkIdToken(idToken, { nonce, now = Date.now() } = {}) {
  const c = decodeJwtPayload(idToken);
  if (!c || typeof c !== 'object') throw new Error('id_token is not a JWT');
  if (!ISSUERS.includes(c.iss)) throw new Error(`unexpected issuer ${c.iss}`);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(process.env.GOOGLE_CLIENT_ID)) throw new Error('id_token was issued to another client');
  if (aud.length > 1 && c.azp !== process.env.GOOGLE_CLIENT_ID) throw new Error('id_token azp is another client');
  if (!c.exp || now > c.exp * 1000 + CLOCK_SKEW_MS) throw new Error('id_token has expired');
  if (!nonce || c.nonce !== nonce) throw new Error('id_token nonce does not match');
  if (!c.sub || typeof c.sub !== 'string') throw new Error('id_token has no sub');

  const email = String(c.email || '').trim().toLowerCase();
  if (!trustworthyEmail(email, c)) throw new Error(`email ${email || '(none)'} is not one Google vouches for`);
  return { sub: c.sub, email, name: String(c.name || '').slice(0, 200) || email };
}

/* The email decides who someone is here (their work, and whether they are an
   instructor), so it has to be an address Google is the authority for — the
   same reasoning that makes the Microsoft side ignore the `email` claim.

   A Google account can be registered with any outside address. Google checks it
   once at sign-up, but nothing stops that address later changing hands while
   the Google account keeps it. Google's own guidance is to rely on the email
   only for Gmail addresses and for Google Workspace accounts, where `hd` names
   the domain and Google is the mail host. Anything else is turned away. */
function trustworthyEmail(email, claims) {
  if (!email.includes('@')) return false;
  if (claims.email_verified !== true && claims.email_verified !== 'true') return false;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') return true;
  return !!claims.hd && String(claims.hd).toLowerCase() === domain;
}

/* ---------------------------------------------------------------- identity */

/* A GUID-shaped id from Google's `sub`, the same every time. Laid out as a
   version-8 (custom) UUID so it can never collide in form with Entra's v4 ids,
   and namespaced so no other provider's number could produce it. */
function oidForSub(sub) {
  const h = crypto.createHash('sha256').update('builders-club:google:' + sub).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/* Who may sign in with Google. A list here is the whole gate, and it is the
   recommended setup: Google sign-in is usually for a few named people, and
   leaving it open would let every Google account in the world start worksheets
   on the instructor's AI budget. Empty means "follow ALLOWED_EMAIL_DOMAINS",
   the same rule Microsoft sign-in has. */
function allowedEmails() {
  return String(process.env.GOOGLE_ALLOWED_EMAILS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

module.exports = {
  configured, pkcePair, authUrl, exchangeCode, checkIdToken, oidForSub, allowedEmails,
  _internal: { decodeJwtPayload, trustworthyEmail, TOKEN_ENDPOINT },
};
