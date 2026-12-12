#!/usr/bin/env node
/*
  Create a password account for someone without a Microsoft account, and print
  the one-time password to pass on to them. They must change it the first time
  they sign in.

  Run it where the data lives. On Railway, that is inside the service:

    railway ssh -- node scripts/add-password-user.js --email guest@example.com --name "Guest Name"

  Forgotten password, or need to lock them out of old sessions?

    railway ssh -- node scripts/add-password-user.js --email guest@example.com --reset

  To make the account an instructor, add the same email to INSTRUCTOR_EMAILS.
  To remove it, delete its file: the command prints the path. Its sessions end
  on their next request.
*/
'use strict';

const path = require('path');

if (typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* no .env */ }
}

const accounts = require('../lib/accounts.js');
const store = require('../lib/store.js');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = arg('email');
  const name = arg('name');
  const reset = process.argv.includes('--reset');
  if (!email) {
    console.error('Usage: node scripts/add-password-user.js --email someone@example.com [--name "Full Name"] [--reset]');
    process.exit(2);
  }
  // Same check the server makes at boot: an account written to the container's
  // own disk would vanish on the next deploy, and the sign-in would just fail.
  store.validateStorageOrExit();

  const password = await accounts.createOrReset({ email, name, reset });
  const e = accounts.normalizeEmail(email);
  const instructors = String(process.env.INSTRUCTOR_EMAILS || '').toLowerCase().split(',').map(s => s.trim());
  console.log('');
  console.log(`  ${reset ? 'Reset' : 'Created'} password account: ${e}`);
  console.log(`  One-time password:  ${password}`);
  console.log(`  Stored at:          ${accounts._internal.accountFile(e)}`);
  console.log(`  Role:               ${instructors.includes(e) ? 'instructor' : 'student (add the email to INSTRUCTOR_EMAILS for the dashboard)'}`);
  console.log('');
  console.log('  They sign in on the site under "Sign in with a password" and must choose');
  console.log('  a new password straight away.');
  console.log('');
}

main().catch(e => { console.error('  ' + e.message); process.exit(1); });
