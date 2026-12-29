'use strict';

// Starting an app from what its last deploy left behind, with whatever
// variables it should have now.
//
// A process is handed its environment once, when it starts. The deploy writes
// that environment to a root-only file and starts the app from it, and Restart
// used to start the app from the same file again, so a variable saved since the
// deploy never arrived. Here the file is rewritten first. The code is untouched:
// nothing is built, installed, or copied.
//
// The same file answers "is this app running with old values?": it is compared
// with what the app would be given now.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../config');
const { computeEnv, computeMissingRequired } = require('../lib/env-compute');
const { inContainer, dockerLimitArgs } = require('../lib/isolation');
const { appConfigFile } = require('./app-user');

const run = (cmd, args, timeout = 60000) => execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// ── the files ────────────────────────────────────────────────────────────────

function envFileFor(app) {
  return app.runtimeType === 'docker'
    ? appConfigFile(app.slug, 'docker.env')
    : path.join(config.paths.apps, app.slug, '.docker.env');
}

// An env file holds one variable a line, so a newline in a value becomes a space.
const oneLine = (v) => String(v ?? '').replace(/\n/g, ' ');

function writeEnvFile(file, env) {
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, Object.entries(env).map(([k, v]) => `${k}=${oneLine(v)}`).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
}

function writePm2File(file, appCfg) {
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ apps: [appCfg] }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

// The environment for a PM2 process. PM2 adds the runner's own environment to
// what it is given, so any platform ASTRODOCK_* the app is not meant to have is
// blanked here.
function pm2Env(env) {
  const out = { ...env, NODE_ENV: config.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('ASTRODOCK_') && !(key in out)) out[key] = '';
  }
  return out;
}

function readPm2App(app) {
  try {
    const cfg = JSON.parse(fs.readFileSync(appConfigFile(app.slug, 'pm2.json'), 'utf8')).apps[0];
    return cfg && cfg.name === app.slug ? cfg : null;
  } catch { return null; }
}

// What the app was last started with, or null if there is no record of it.
function runningEnv(app) {
  if (!inContainer(app)) { const cfg = readPm2App(app); return cfg ? cfg.env || {} : null; }
  try {
    const out = {};
    for (const line of fs.readFileSync(envFileFor(app), 'utf8').split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
  } catch { return null; }
}

// ── what a build used ────────────────────────────────────────────────────────

// Names that frontend tools compile into the page. A restart cannot change
// those; only a build can.
const BUILD_TIME = /^(VITE|NEXT_PUBLIC|NUXT_PUBLIC|REACT_APP|EXPO_PUBLIC|GATSBY|PUBLIC)_/;
const hash = (v) => crypto.createHash('sha256').update(String(v ?? '')).digest('hex');
const ours = (key) => key !== 'PORT' && key !== 'NODE_ENV' && !key.startsWith('ASTRODOCK_');

/** Called by a deploy that worked: the variables its build could have used. */
function recordBuild(app, env, { hasServer = true } = {}) {
  const file = appConfigFile(app.slug, 'built.json');
  const keys = {};
  // A Dockerfile build is not given the app's variables at all.
  if (app.runtimeType !== 'docker') {
    for (const [k, v] of Object.entries(env)) if (ours(k) && (!hasServer || BUILD_TIME.test(k))) keys[k] = hash(v);
  }
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ hasServer, keys }) + '\n', { flag: 'wx', mode: 0o600 });
}

function readBuild(app) {
  try { return JSON.parse(fs.readFileSync(appConfigFile(app.slug, 'built.json'), 'utf8')); } catch { return null; }
}

// ── what has changed ─────────────────────────────────────────────────────────

/**
 * Names of the variables whose saved value is not the one in use. `restart`:
 * a restart loads them. `rebuild`: they are compiled in, so they need a deploy.
 */
function pendingEnv(app, envVars) {
  const now = computeEnv(app, envVars);
  const built = readBuild(app);
  const running = built && !built.hasServer ? null : runningEnv(app);
  const same = (a, b) => oneLine(a) === oneLine(b);

  const rebuild = new Set();
  if (app.runtimeType !== 'docker') {
    if (built) {
      const watched = (k) => ours(k) && (!built.hasServer || BUILD_TIME.test(k));
      for (const k of new Set([...Object.keys(built.keys), ...Object.keys(now).filter(watched)])) {
        if (built.keys[k] !== (k in now ? hash(now[k]) : undefined)) rebuild.add(k);
      }
    } else if (running) {
      // Deployed before builds were recorded, and not restarted since.
      for (const k of new Set([...Object.keys(running), ...Object.keys(now)])) {
        if (BUILD_TIME.test(k) && !same(running[k], now[k])) rebuild.add(k);
      }
    }
  }

  const restart = [];
  if (running) {
    for (const k of new Set([...Object.keys(running), ...Object.keys(now)])) {
      if (rebuild.has(k) || same(running[k], now[k])) continue;
      // The platform's own: only a value that changed, such as a new app secret.
      // One it has started or stopped sending is an Astrodock update, not
      // something anybody did to this app.
      if (ours(k) || (k.startsWith('ASTRODOCK_') && running[k] && now[k])) restart.push(k);
    }
  }
  return { restart: restart.sort(), rebuild: [...rebuild].sort() };
}

// ── starting ─────────────────────────────────────────────────────────────────

function startPm2(slug, file) {
  try { run('pm2', ['delete', slug]); } catch { /* not running */ }
  const out = run('pm2', ['start', file]);
  try { run('pm2', ['save']); } catch { /* the next save records it */ }
  return out;
}

/** `docker run` arguments for an app's container, for both kinds of app that have one. */
function dockerRunArgs(app, { network, image }) {
  const args = ['run', '-d', '--name', `app-${app.slug}`, '--network', network, '--restart', 'unless-stopped',
    ...dockerLimitArgs(app),
    // no-new-privileges stops setuid binaries in the image from raising privileges;
    // the pid cap stops a fork bomb from taking the host down with it.
    '--security-opt', 'no-new-privileges', '--pids-limit', '1024',
    // Container logs are otherwise kept forever, and an app that logs a lot fills
    // the disk for everyone.
    '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3'];
  if (app.runtimeType === 'docker') {
    // NET_RAW lets a process forge packets on the shared network (ARP spoofing
    // toward the api and runner); MKNOD and AUDIT_WRITE are not needed by apps.
    // The rest of Docker's defaults stay, since many images switch users at start.
    args.push('--cap-drop', 'NET_RAW', '--cap-drop', 'MKNOD', '--cap-drop', 'AUDIT_WRITE');
  } else {
    args.push('--init', '--cap-drop', 'ALL', '--label', `astrodock.app=${app.slug}`);
  }
  return [...args, '--env-file', envFileFor(app), image];
}

function refuse(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function restartPm2(app, env) {
  const file = appConfigFile(app.slug, 'pm2.json');
  const before = readPm2App(app);
  writePm2File(file, { ...before, env: pm2Env(env) });
  try { startPm2(app.slug, file); }
  catch (err) {
    writePm2File(file, before);
    try { startPm2(app.slug, file); } catch { /* the first error is the one to report */ }
    throw err;
  }
}

async function restartContainer(app, env) {
  const name = `app-${app.slug}`;
  const old = `${name}-old`;
  const file = envFileFor(app);
  // The exact image this container runs. Its tag can have moved on, to a build
  // whose deploy then failed.
  const [id, tag] = run('docker', ['inspect', name, '--format', '{{.Image}}|{{.Config.Image}}']).split('|');
  let image = id;
  try { if (run('docker', ['image', 'inspect', tag, '--format', '{{.Id}}']) === id) image = tag; } catch { /* the tag is gone */ }
  const network = await require('./network').resolveDockerNetwork();
  const before = fs.readFileSync(file, 'utf8');

  try { run('docker', ['rm', '-f', old]); } catch { /* none left over */ }
  // The old container is set aside until the new one has started.
  run('docker', ['stop', '-t', '10', name]);
  try {
    run('docker', ['rename', name, old]);
    writeEnvFile(file, app.runtimeType === 'docker' ? env : { ...env, NODE_ENV: config.env });
    run('docker', dockerRunArgs(app, { network, image }));
  } catch (err) {
    try {
      let renamed = true;
      try { run('docker', ['inspect', old]); } catch { renamed = false; }
      if (renamed) {
        try { run('docker', ['rm', '-f', name]); } catch { /* never created */ }
        run('docker', ['rename', old, name]);
      }
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, before, { flag: 'wx', mode: 0o600 });
      run('docker', ['start', name]);
    } catch { /* the first error is the one to report */ }
    throw err;
  }
  try { run('docker', ['rm', '-f', old]); } catch { /* removed next time */ }
}

const busy = new Set();

/**
 * Restart an app with the variables saved now. `loaded` names the ones that
 * changed. Refused, with the app left alone, when a required one has no value.
 */
async function restartApp(app, envVars) {
  const missing = computeMissingRequired(app, envVars);
  if (missing.length) {
    throw refuse(422, `Not restarted: ${missing.map((m) => m.key).join(', ')} ${missing.length === 1 ? 'needs' : 'need'} a value first. The app was left as it was.`, { missing });
  }
  if (busy.has(app.slug)) throw refuse(409, 'This app is already restarting.');
  busy.add(app.slug);
  try {
    // Last deployed before this record was kept: all that can be done is to
    // start the same thing again.
    if (!runningEnv(app)) {
      require('./process-control').restart(app);
      return { reloaded: false, loaded: [], rebuild: [] };
    }
    const { restart: loaded, rebuild } = pendingEnv(app, envVars);
    const env = computeEnv(app, envVars);
    // Kept from here on, since the file the build's values could be read from is
    // about to be replaced.
    if (!readBuild(app)) recordBuild(app, runningEnv(app));
    if (inContainer(app)) await restartContainer(app, env);
    else restartPm2(app, env);
    return { reloaded: true, loaded, rebuild };
  } finally { busy.delete(app.slug); }
}

module.exports = {
  envFileFor, writeEnvFile, writePm2File, pm2Env, startPm2, dockerRunArgs, recordBuild, runningEnv, pendingEnv, restartApp
};
