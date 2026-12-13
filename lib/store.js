'use strict';
/*
  Builders Club — per-student storage.

  One folder per student under DATA_DIR/students/<oid>/:
    state.json     answers, XP, streak, artifacts, mastery, review threads
    settings.json  their engine + progression choices
    profile.json   name, email, first/last seen — what the roster reads
    usage.json     AI calls per UTC day, for the daily cap
    approvals.json steps an instructor passed by hand (see lib/approvals.js)
    backups/       snapshots of state.json, newest 100

  On Railway this lives on the attached Volume, so it survives redeploys. The
  service must run a single replica: writes are synchronous and last-write-wins
  within one process, which is only safe because there is exactly one.
*/

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR
  || process.env.RAILWAY_VOLUME_MOUNT_PATH
  || path.join(__dirname, '..', 'data');

const STUDENTS_DIR = path.join(DATA_DIR, 'students');

/* Student ids come from Microsoft's `oid` claim, which is always a GUID. Every
   path is built from one, so anything that isn't a GUID never reaches the disk. */
const OID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isOid(oid) { return OID_RE.test(String(oid || '')); }

function assertOid(oid) {
  if (!isOid(oid)) throw new Error('bad student id');
  return String(oid).toLowerCase();
}

function studentDir(oid) {
  const dir = path.join(STUDENTS_DIR, assertOid(oid));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// Atomic: a crash mid-write can never leave a half-written file behind.
function writeJSON(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

/* ---------------------------------------------------------------- state */

const DEFAULT_STATE = {
  meta: { version: 1, updatedAt: 0 },
  xp: 0, streak: 0, lastActiveDay: '',
  steps: {}, artifacts: {}, mastery: {},
};

function freshState() { return JSON.parse(JSON.stringify(DEFAULT_STATE)); }

function stateFile(oid) { return path.join(studentDir(oid), 'state.json'); }

function readState(oid) { return readJSON(stateFile(oid), freshState()); }

/* Snapshots of state.json, taken the moment BEFORE any meaningful change lands —
   a step completed, submitted, redone, mastered, or an artifact earned/removed.
   Typing doesn't count, so every snapshot marks a real event and any accident can
   be rolled back to just before it happened. Newest 100 kept. */
function stateSignature(s) {
  const steps = s.steps || {};
  return JSON.stringify([
    Object.keys(steps).sort().map(k => [k, steps[k].status, steps[k].attempts]),
    Object.keys(s.mastery || {}).sort(),
    Object.keys(s.artifacts || {}).sort(),
  ]);
}

function backupDir(oid) { return path.join(studentDir(oid), 'backups'); }

function backupState(oid, next) {
  try {
    const file = stateFile(oid);
    if (!fs.existsSync(file)) return;
    if (stateSignature(readState(oid)) === stateSignature(next)) return; // just typing — not an event
    const dir = backupDir(oid);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(file, path.join(dir, `state-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
    const files = fs.readdirSync(dir).filter(f => /^state-.*\.json$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 100))) fs.unlinkSync(path.join(dir, f));
  } catch { /* a failed backup must never block the save itself */ }
}

function writeState(oid, obj) {
  backupState(oid, obj);
  writeJSON(stateFile(oid), obj);
}

const BACKUP_FILE_RE = /^state-[\w-]+\.json$/;

function listBackups(oid) {
  const dir = backupDir(oid);
  try {
    return fs.readdirSync(dir)
      .filter(f => BACKUP_FILE_RE.test(f))
      .sort().reverse().slice(0, 15)
      .map(f => {
        let done = 0, xp = 0;
        const s = readJSON(path.join(dir, f), null);
        if (s) {
          done = Object.values(s.steps || {}).filter(st => st && st.status === 'done').length;
          xp = s.xp || 0;
        }
        return { file: f, ts: fs.statSync(path.join(dir, f)).mtimeMs, done, xp };
      });
  } catch { return []; } // no backups yet
}

// Restoring snapshots the CURRENT state first, so a restore is itself undoable.
function restoreBackup(oid, file) {
  if (!BACKUP_FILE_RE.test(String(file || ''))) return false;
  const src = path.join(backupDir(oid), file);
  if (!fs.existsSync(src)) return false;
  const restored = readJSON(src, null);
  if (!restored) return false;
  writeState(oid, withApprovalsSeen(oid, restored));
  return true;
}

function resetState(oid) { writeState(oid, withApprovalsSeen(oid, freshState())); }

/* A reset or a rollback is the student choosing where their work stands. Every
   approval made so far counts as seen, or the next save would put it back. */
function withApprovalsSeen(oid, state) {
  const seen = { ...(state.approvalsSeen || {}) };
  for (const a of readApprovals(oid)) if (a && a.id) seen[a.id] = a.ts;
  return { ...state, approvalsSeen: seen };
}

/* ---------------------------------------------------------------- settings */

function settingsFile(oid) { return path.join(studentDir(oid), 'settings.json'); }
function readSettings(oid) { return readJSON(settingsFile(oid), {}); }
function writeSettings(oid, obj) { writeJSON(settingsFile(oid), obj); }

/* ---------------------------------------------------------------- profile */

function profileFile(oid) { return path.join(studentDir(oid), 'profile.json'); }

function readProfile(oid) { return readJSON(profileFile(oid), null) || {}; }

// Called on every sign-in: keeps name/email current if the school changes them.
function upsertProfile({ oid, name, email, ins, unverified }) {
  const now = Date.now();
  const prev = readJSON(profileFile(oid), null) || {};
  const profile = {
    oid: assertOid(oid),
    name: name || prev.name || email || '',
    email: email || prev.email || '',
    // Class-code instructors have no email to match against a list, so the
    // roster needs the flag recorded here to leave them out of it.
    ins: ins === undefined ? !!prev.ins : !!ins,
    // A Google account whose address Google doesn't vouch for: the email is
    // shown, but never matched to anyone's work or role. Set by each sign-in.
    ...(unverified ? { unverified: true } : {}),
    firstSeen: prev.firstSeen || now,
    lastSeen: now,
  };
  writeJSON(profileFile(oid), profile);
  lastTouch.set(profile.oid, now);
  return profile;
}

/* Sign-ins and explicit foreground visits share one timestamp and write budget.
   No per-event history: once every 5 minutes is plenty for the roster. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const lastTouch = new Map();

function touchLastSeen(oid) {
  const key = assertOid(oid);
  const now = Date.now();
  if (lastTouch.has(key) && now - lastTouch.get(key) < TOUCH_INTERVAL_MS) return;
  const profile = readJSON(profileFile(key), null);
  if (!profile) return; // no profile until they sign in
  // Respect the persisted write budget after a server restart, too. Do not
  // invent a timestamp for an older profile until actual activity arrives.
  if (Number.isFinite(profile.lastSeen) && profile.lastSeen > 0 && now - profile.lastSeen < TOUCH_INTERVAL_MS) {
    lastTouch.set(key, profile.lastSeen);
    return;
  }
  profile.lastSeen = now;
  writeJSON(profileFile(key), profile);
  lastTouch.set(key, now); // a failed write must not suppress the next attempt
}

/* ---------------------------------------------------------------- approvals

   Written only by an instructor, never by the student's own save, which is
   what lets the server re-apply an approval to a stale tab's state. */

function approvalsFile(oid) { return path.join(studentDir(oid), 'approvals.json'); }

function readApprovals(oid) {
  const list = readJSON(approvalsFile(oid), []);
  return Array.isArray(list) ? list : [];
}

function addApproval(oid, approval) {
  writeJSON(approvalsFile(oid), [...readApprovals(oid), approval]);
}

/* ---------------------------------------------------------------- usage / daily cap */

function usageFile(oid) { return path.join(studentDir(oid), 'usage.json'); }
function todayKey() { return new Date().toISOString().slice(0, 10); } // UTC day

function readUsage(oid) { return readJSON(usageFile(oid), {}); }

function usageToday(oid) {
  const day = readUsage(oid)[todayKey()] || {};
  return Object.values(day).reduce((n, v) => n + (Number(v) || 0), 0);
}

function bumpUsage(oid, kind) {
  const usage = readUsage(oid);
  const day = todayKey();
  usage[day] = usage[day] || {};
  usage[day][kind] = (usage[day][kind] || 0) + 1;
  // A week of history is enough to answer "did they hit the cap yesterday?"
  const keep = Object.keys(usage).sort().slice(-7);
  const pruned = {};
  for (const k of keep) pruned[k] = usage[k];
  writeJSON(usageFile(oid), pruned);
}

/* ---------------------------------------------------------------- roster */

// One row per student who has ever signed in. A class is a few dozen folders,
// so reading them per request is cheaper than keeping a cache honest.
function listStudents() {
  let dirs = [];
  try { dirs = fs.readdirSync(STUDENTS_DIR).filter(isOid); } catch { return []; }
  return dirs.map(oid => {
    const profile = readJSON(path.join(STUDENTS_DIR, oid, 'profile.json'), null) || {};
    const state = readJSON(path.join(STUDENTS_DIR, oid, 'state.json'), null) || {};
    const steps = state.steps || {};
    return {
      oid,
      name: profile.name || '(unknown)',
      email: profile.email || '',
      ins: !!profile.ins,
      unverified: !!profile.unverified,
      firstSeen: profile.firstSeen || 0,
      lastSeen: profile.lastSeen || 0,
      stepsDone: Object.values(steps).filter(st => st && st.status === 'done').length,
      xp: state.xp || 0,
      artifacts: Object.keys(state.artifacts || {}).length,
    };
  }).sort((a, b) => b.lastSeen - a.lastSeen);
}

/* The account that already uses this address, for a sign-in method that has
   its own ids (Google) to land on the same work. The most recently seen wins if
   there is more than one. A class is a few dozen folders, the same bet
   listStudents makes. */
function findOidByEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null;
  let best = null;
  for (const s of listStudents()) {
    if (s.unverified || String(s.email || '').toLowerCase() !== e) continue;
    if (!best || s.lastSeen > best.lastSeen) best = s;
  }
  return best ? best.oid.toLowerCase() : null;
}

function studentExists(oid) {
  return isOid(oid) && fs.existsSync(path.join(STUDENTS_DIR, String(oid).toLowerCase()));
}

/* ---------------------------------------------------------------- class archive

   Every student's work in one file, downloaded from the running site. The
   platform's own volume backups are the first line of defence, but they live on
   the platform, they are a paid feature on some plans, and wiping a volume takes
   its backups with it. This is the copy an instructor can keep somewhere else
   entirely, and restore into a fresh service.

   Snapshots (backups/) and AI usage counters are deliberately left out: the
   first would dwarf the work itself, and the second is a rate limit, not
   something worth carrying between disks. */

const ARCHIVE_KIND = 'builders-club-class-archive';

function exportArchive() {
  let dirs = [];
  try { dirs = fs.readdirSync(STUDENTS_DIR).filter(isOid); } catch { /* nobody has signed in yet */ }
  const students = dirs.map(oid => ({
    oid,
    profile: readJSON(path.join(STUDENTS_DIR, oid, 'profile.json'), null) || {},
    state: readJSON(path.join(STUDENTS_DIR, oid, 'state.json'), null) || freshState(),
    settings: readJSON(path.join(STUDENTS_DIR, oid, 'settings.json'), null) || {},
    approvals: readApprovals(oid),
  }));
  return { kind: ARCHIVE_KIND, version: 1, exportedAt: Date.now(), students };
}

/* Restoring is additive: it writes the students the archive names and leaves
   everyone else alone, so a stale archive can never delete a student who has
   signed in since. Each write goes through writeState, which snapshots whatever
   is on disk first — restoring onto live work is itself undoable, per student. */
function importArchive(archive) {
  if (!archive || typeof archive !== 'object' || archive.kind !== ARCHIVE_KIND || !Array.isArray(archive.students)) {
    return { ok: false, error: 'That file is not a class archive.' };
  }
  let restored = 0, skipped = 0;
  for (const entry of archive.students) {
    const oid = entry && entry.oid;
    const state = entry && entry.state;
    // Same shape check the save route makes: anything that isn't a worksheet
    // state would overwrite real work with nonsense.
    if (!isOid(oid) || !state || typeof state !== 'object' || typeof state.steps !== 'object' || state.steps === null) {
      skipped++;
      continue;
    }
    // Approvals come back with the state they were applied to. An archive from
    // before approvals existed has none, and then whatever is on disk counts as
    // seen: a restore puts the work back as it was, it doesn't re-approve.
    if (Array.isArray(entry.approvals)) writeJSON(approvalsFile(oid), entry.approvals);
    writeState(oid, withApprovalsSeen(oid, state));
    if (entry.settings && typeof entry.settings === 'object') writeSettings(oid, entry.settings);
    // A live profile is more current than an archived one, so it wins. On a
    // fresh disk there is none, and the archive is what gives the roster names.
    if (entry.profile && typeof entry.profile === 'object' && !fs.existsSync(profileFile(oid))) {
      writeJSON(profileFile(oid), { ...entry.profile, oid: assertOid(oid) });
    }
    restored++;
  }
  return { ok: true, restored, skipped };
}

/* ---------------------------------------------------------------- storage checks

   A worksheet site that quietly forgets a semester of work is worse than one
   that refuses to start, so both checks below are fatal. This exists because
   the opposite happened: a deploy with no Volume wrote to the container's own
   disk, every redeploy threw it away, and nothing said a word. */

// Same signal as lib/auth.js. Duplicated rather than imported: auth.js already
// requires this module, so importing back would be a cycle. Keep them in step.
const ON_A_HOST = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);

// Set once at boot by validateStorageOrExit, reported by /healthz.
let storageState = { path: DATA_DIR, writable: null, persistent: null };

function storageStatus() { return { ...storageState }; }

// Is DATA_DIR inside the mounted volume? A subdirectory of it is fine and
// deliberate; a path outside it is almost certainly a mistake.
function insideVolume() {
  const mount = String(process.env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
  if (!mount) return false;
  const rel = path.relative(path.resolve(mount), path.resolve(DATA_DIR));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/* Prove the directory takes writes, rather than trusting that an environment
   variable implies a working disk. A read-only or wrongly-owned mount looks
   perfectly configured until the first save — and worse, backupState swallows
   its own errors by design, so snapshots would fail in silence. */
function probeWritable() {
  const probe = path.join(DATA_DIR, `.write-probe-${process.pid}`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return null;
  } catch (e) {
    try { fs.unlinkSync(probe); } catch { /* nothing to clean up */ }
    return e.message;
  }
}

function validateStorageOrExit() {
  const problems = [];
  const volume = String(process.env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
  const ephemeralOk = process.env.ALLOW_EPHEMERAL_DATA === '1';

  /* The question is whether this path survives a deploy, not whether anyone
     set a variable. A DATA_DIR pointing off the volume is thrown away exactly
     as surely as no volume at all, so both are the same failure and setting
     DATA_DIR must not be a way to opt out of the check. Off a hosting
     platform, an ordinary local folder persists and there is nothing to
     verify. */
  const persistent = ON_A_HOST ? (!!volume && insideVolume()) : true;
  storageState.persistent = persistent;

  if (!persistent && !ephemeralOk) {
    problems.push('No persistent disk. Student work would be erased on the next deploy.');
    problems.push('');
    problems.push(`     This server would write to ${DATA_DIR}, which belongs to the container.`);
    problems.push('');
    if (volume) {
      problems.push(`     A Volume is mounted at ${volume}, but DATA_DIR points outside it.`);
      problems.push('     Fix it: clear DATA_DIR, or point it inside the volume.');
    } else {
      problems.push('     Fix it: add a Volume to THIS service, mount path /data, and leave');
      problems.push('     DATA_DIR unset so the volume is picked up automatically. Turn on a');
      problems.push('     daily backup schedule for the volume while you are there.');
    }
    problems.push('');
    problems.push('     Deliberately running a throwaway deploy? Set ALLOW_EPHEMERAL_DATA=1.');
  }

  const writeError = probeWritable();
  storageState.writable = !writeError;
  if (writeError) {
    problems.push(`Cannot write to ${DATA_DIR} — nothing could be saved.`);
    problems.push('     ' + writeError);
    problems.push('     A mounted volume can still be read-only or owned by another user.');
  }

  if (problems.length) {
    console.error('\n  Builders Club worksheets cannot start:\n');
    // Already-indented and blank lines are layout, not bullets.
    for (const p of problems) console.error(p === '' || p.startsWith(' ') ? p : '  • ' + p);
    console.error('\n  See .env.example for every setting.\n');
    process.exit(1);
  }

  if (!persistent && ephemeralOk) {
    console.warn('  [warn] ALLOW_EPHEMERAL_DATA is on — student work is erased on every deploy.');
  }
}

module.exports = {
  DATA_DIR,
  isOid, assertOid, studentDir,
  DEFAULT_STATE, freshState, readState, writeState, resetState,
  listBackups, restoreBackup,
  readSettings, writeSettings,
  readProfile, upsertProfile, touchLastSeen,
  readApprovals, addApproval,
  usageToday, bumpUsage,
  listStudents, studentExists, findOidByEmail,
  exportArchive, importArchive,
  validateStorageOrExit, storageStatus,
};
