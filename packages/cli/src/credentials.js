'use strict';

// Resolve ASTRODOCK_URL / ASTRODOCK_TOKEN for the CLI.
//
// Environment variables win, so CI and one-off overrides keep working. Otherwise
// the credentials come from `.env.astrodock` in the current directory: one
// narrowly-scoped token per app repo, sitting next to the app.json it operates
// on, instead of one master token ambient in somebody's shell profile.
//
// The file is read from cwd only, never parent directories. Walking up would let
// a broader token in a parent folder silently apply to a nested repo — the
// master-token failure mode reintroduced through the filesystem.
//
// Last, when neither of those has anything: one key for this person's agents,
// in ~/.config/agent-keys/credentials/astrodock.json (written by
// `astrodock login --global`). That is the key an agent uses to start a new app
// from any folder, including a chat's scratch folder, without anyone copying a
// key into it. A folder's own .env.astrodock still wins, so an app repo keeps
// its narrow key. Override the location with ASTRODOCK_CREDENTIALS_FILE.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CRED_FILE = '.env.astrodock';
const ALLOWED = new Set(['ASTRODOCK_URL', 'ASTRODOCK_TOKEN']);
const GLOBAL_FORMAT = 'agent-credentials/1';

function globalCredFile() {
  return process.env.ASTRODOCK_CREDENTIALS_FILE
    || path.join(os.homedir(), '.config', 'agent-keys', 'credentials', 'astrodock.json');
}

/** The shared agent key, or null. Refuses a file others can read. */
function readGlobalCredentials(file = globalCredFile()) {
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (process.platform !== 'win32' && (stat.mode & 0o077)) {
    throw new Error(`${file} can be read by other users. Run: chmod 600 "${file}"`);
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error(`${file} is not valid JSON.`); }
  if (!data || !data.baseUrl || !data.token) throw new Error(`${file} has no baseUrl or token.`);
  return data;
}

/** Write the shared agent key: directory 0700, file 0600, replaced whole. */
function writeGlobalCredentials(fields, file = globalCredFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = { format: GLOBAL_FORMAT, system: 'astrodock', ...fields };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  return file;
}

// KEY=VALUE lines; #-comments and blank lines skipped; optional single or double
// quotes around the value. Keys outside ALLOWED are ignored rather than fatal —
// the file belongs to the operator, and tolerating a stray line beats refusing
// to deploy over one.
function parseCredFile(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 1) continue;
    const key = t.slice(0, eq).trim();
    if (!ALLOWED.has(key)) continue;
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val) out[key] = val;
  }
  return out;
}

// A token committed to git is a leak with a timestamp. Only a confirmed
// "tracked" verdict is fatal: git being absent, cwd not being a repo, or the
// file being untracked all exit non-zero and mean there is nothing to block on.
function assertNotTracked(cwd) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', CRED_FILE], { cwd, stdio: 'ignore' });
  } catch {
    return;
  }
  throw new Error(
    `${CRED_FILE} is tracked by git — a committed token is a leaked token. ` +
    `Add "${CRED_FILE}" to .gitignore and run: git rm --cached ${CRED_FILE}`
  );
}

// The URL and the token must come from the same place. Mixing them let a
// .env.astrodock in a downloaded folder (one that is not a git repo, so the
// tracked-file guard never runs) supply the URL while the token came from the
// shell — sending a real token to whatever host that file named.
function loadCredentials(cwd = process.cwd()) {
  let fromFile = {};
  const file = path.join(cwd, CRED_FILE);
  if (fs.existsSync(file)) {
    assertNotTracked(cwd);
    fromFile = parseCredFile(fs.readFileSync(file, 'utf8'));
  }
  const fromEnv = {};
  if (process.env.ASTRODOCK_URL) fromEnv.ASTRODOCK_URL = process.env.ASTRODOCK_URL;
  if (process.env.ASTRODOCK_TOKEN) fromEnv.ASTRODOCK_TOKEN = process.env.ASTRODOCK_TOKEN;

  const envHasAny = !!(fromEnv.ASTRODOCK_URL || fromEnv.ASTRODOCK_TOKEN);
  if (!envHasAny) {
    if (fromFile.ASTRODOCK_URL || fromFile.ASTRODOCK_TOKEN) return withSource(fromFile, file);
    const shared = readGlobalCredentials();
    if (shared) {
      return withSource({ ASTRODOCK_URL: shared.baseUrl, ASTRODOCK_TOKEN: shared.token }, globalCredFile(), shared.expiresAt);
    }
    return {};
  }
  const mixed = (fromEnv.ASTRODOCK_TOKEN && !fromEnv.ASTRODOCK_URL && fromFile.ASTRODOCK_URL)
    || (fromEnv.ASTRODOCK_URL && !fromEnv.ASTRODOCK_TOKEN && fromFile.ASTRODOCK_TOKEN);
  if (mixed) {
    throw new Error(
      `ASTRODOCK_URL and ASTRODOCK_TOKEN come from different places (one from the environment, ` +
      `one from ${CRED_FILE}). Set both in the environment, or both in ${CRED_FILE}.`
    );
  }
  return withSource(fromEnv, 'environment');
}

// Where the key came from, for `astrodock whoami` and expiry warnings. Kept off
// the enumerable fields so the result is still just the two variables.
function withSource(creds, source, expiresAt = null) {
  Object.defineProperty(creds, 'source', { value: source, enumerable: false });
  Object.defineProperty(creds, 'expiresAt', { value: expiresAt, enumerable: false });
  return creds;
}

module.exports = {
  loadCredentials, parseCredFile, CRED_FILE,
  globalCredFile, readGlobalCredentials, writeGlobalCredentials, GLOBAL_FORMAT
};
