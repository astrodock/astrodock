#!/usr/bin/env node
'use strict';

// Forked child process: performs a single deploy and records progress to the
// Deployment row. Branches on runtime.type (node buildpack vs Dockerfile).
// Receives { deploymentId, appSlug } as JSON in argv[2].

const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { eq } = require('drizzle-orm');
const config = require('../config');
const { db, schema, close } = require('../db');
const { computeEnv, computeMissingRequired } = require('../lib/env-compute');
const { emitEvent } = require('../lib/events');
const processControl = require('./process-control');
const { maskSecrets, platformSecretValues } = require('./app-ops');
const appUsers = require('./app-user');
const guard = require('./build-guard');
const { appConfigFile } = appUsers;

function exec(cmd, opts = {}) {
  return execSync(cmd, { encoding: 'utf8', timeout: config.deploy.buildTimeoutMs, ...opts }).trim();
}

const within = (root, p) => p === root || p.startsWith(root + path.sep);

// Values read from the database that reach git and docker command lines. The
// API checks them on the way in, but a database can be written other ways (a
// restored backup is arbitrary SQL), and this process runs them as root next to
// the Docker socket. So they are checked again here, where they are used.
const SAFE = {
  slug: (v) => /^[a-z0-9-]{1,40}$/.test(v),
  branch: (v) => /^[A-Za-z0-9._/-]{1,200}$/.test(v) && !v.startsWith('-') && !v.includes('..'),
  githubRepo: (v) => /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(v) && !v.includes('..'),
  path: (v) => /^[A-Za-z0-9._/-]{0,200}$/.test(v) && !v.includes('..') && !v.startsWith('-'),
  commit: (v) => /^[0-9a-f]{7,40}$/.test(v)
};

function checkDeployInputs(app, deployment, targetCommit) {
  const bad = [];
  if (!SAFE.slug(String(app.slug || ''))) bad.push('slug');
  if (app.branch != null && app.branch !== '' && !SAFE.branch(String(app.branch))) bad.push('branch');
  if (app.githubRepo && !SAFE.githubRepo(String(app.githubRepo))) bad.push('repository');
  if (app.repoPath && !SAFE.path(String(app.repoPath))) bad.push('repository path');
  if (app.dockerfile && !SAFE.path(String(app.dockerfile))) bad.push('Dockerfile path');
  if (targetCommit && !SAFE.commit(String(targetCommit))) bad.push('target commit');
  const hash = deployment.commitHash;
  if (hash && hash !== 'local' && !SAFE.commit(String(hash))) bad.push('commit');
  if (bad.length) throw new Error(`Refusing to deploy: this app's ${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not in a valid format.`);
}

// The repo, its build output and app.repoPath are all controlled by the app, and
// they are copied by root. A `dist` that is a symlink to /data/apps or
// /data/backups got rsync'ed — contents and all — into the app's public static
// folder. So every source directory is resolved to its real path and has to stay
// inside the tree it came from.
function realInside(dir, root, label) {
  const real = fs.realpathSync(dir);
  if (!within(fs.realpathSync(root), real)) {
    throw new Error(`${label} resolves outside the app's source (${path.relative(root, dir) || '.'} is a link out of the repository)`);
  }
  return real;
}

async function run() {
  const { deploymentId, appSlug, localTarball, targetCommit } = JSON.parse(process.argv[2]);

  const depRows = await db.select().from(schema.deployments).where(eq(schema.deployments.id, deploymentId)).limit(1);
  const appRows = await db.select().from(schema.apps).where(eq(schema.apps.slug, appSlug)).limit(1);
  const deployment = depRows[0];
  const app = appRows[0];
  if (!deployment || !app) { console.error('deployment or app not found'); process.exit(1); }

  const envVars = await db.select().from(schema.appEnvVars).where(eq(schema.appEnvVars.appId, app.id));

  let log = '';
  let commitHash = deployment.commitHash || '';
  let commitMessage = deployment.commitMessage || '';

  // Never let the GitHub token reach the stored log (raw, in a URL, or base64 in an
  // auth header), nor this app's own secret values: build output that echoes one
  // would otherwise be stored and readable with apps:read.
  const platformSecrets = platformSecretValues(app, envVars);
  function redact(s) {
    let out = maskSecrets(String(s), envVars, platformSecrets).text;
    if (config.github.pat) {
      out = out.split(config.github.pat).join('***');
      const b64 = Buffer.from(`x-access-token:${config.github.pat}`).toString('base64');
      out = out.split(b64).join('***');
    }
    out = out.replace(/x-access-token:[^@\s]*@/g, 'x-access-token:***@');
    out = out.replace(/Authorization: Basic [A-Za-z0-9+/=]+/g, 'Authorization: Basic ***');
    return out;
  }
  const LOG_MAX = 256 * 1024; // cap stored deploy logs so a noisy build can't bloat the row
  async function appendLog(msg) {
    log += `[${new Date().toISOString()}] ${redact(msg)}\n`;
    if (log.length > LOG_MAX) log = '…[earlier build output truncated]\n' + log.slice(log.length - LOG_MAX);
    await db.update(schema.deployments).set({ log }).where(eq(schema.deployments.id, deploymentId));
  }
  async function setStatus(status) {
    await db.update(schema.deployments).set({ status, log }).where(eq(schema.deployments.id, deploymentId));
  }

  try {
    checkDeployInputs(app, deployment, targetCommit);
    // Re-run the gate defensively.
    const missing = computeMissingRequired(app, envVars);
    if (missing.length) throw new Error(`Missing required variables: ${missing.map((m) => m.key).join(', ')}`);

    // Before anything is touched: is there room to build at all?
    const room = guard.plan(app);
    if (room.note) await appendLog(room.note);

    const repoDir = path.join(config.paths.repos, app.slug);
    fs.mkdirSync(config.paths.repos, { recursive: true });

    // 1. source: extract a local upload, or clone/pull from GitHub
    await setStatus('cloning');
    if (localTarball) {
      await appendLog('Extracting local upload');
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.mkdirSync(repoDir, { recursive: true });
      // --no-same-owner: as root, tar would otherwise keep whatever uid the archive names.
      exec(`tar xzf "${localTarball}" --no-same-owner -C "${repoDir}"`);
      try { fs.rmSync(localTarball, { force: true }); } catch { /* ignore */ }
      commitHash = commitHash || 'local';
      commitMessage = commitMessage || 'local upload';
    } else {
      // Pass the token as a per-invocation auth header and keep the stored remote
      // tokenless, so the PAT is never written to <repo>/.git/config on disk. The
      // header goes through the environment (GIT_CONFIG_*), not `git -c` on the
      // command line: argv is readable by every process on the box through
      // /proc/<pid>/cmdline, and Node apps share this container's process table.
      const tokenlessUrl = `https://github.com/${app.githubRepo}.git`;
      const authHeader = `Authorization: Basic ${Buffer.from(`x-access-token:${config.github.pat}`).toString('base64')}`;
      const gitEnv = {
        env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: authHeader }
      };
      if (fs.existsSync(path.join(repoDir, '.git'))) {
        await appendLog(`Pulling ${app.githubRepo} (${app.branch})`);
        exec(`git -C "${repoDir}" fetch origin`, gitEnv);
      } else {
        await appendLog(`Cloning ${app.githubRepo} (${app.branch})`);
        fs.rmSync(repoDir, { recursive: true, force: true });
        exec(`git clone --branch "${app.branch}" --single-branch "${tokenlessUrl}" "${repoDir}"`, gitEnv);
        exec(`git -C "${repoDir}" fetch origin`, gitEnv); // ensure rollback target commits are present
      }
      if (targetCommit) {
        // Rollback / pinned deploy: check out the requested commit instead of branch HEAD.
        await appendLog(`Rolling back to commit ${targetCommit}`);
        exec(`git -C "${repoDir}" reset --hard "${targetCommit}"`);
      } else {
        exec(`git -C "${repoDir}" reset --hard "origin/${app.branch}"`);
      }
      if (!commitHash) commitHash = exec(`git -C "${repoDir}" rev-parse --short HEAD`);
      if (commitHash !== 'local' && !SAFE.commit(String(commitHash).trim())) throw new Error('git returned an unexpected commit id.');
      if (!commitMessage) commitMessage = exec(`git -C "${repoDir}" log -1 --pretty=%s`);
    }
    await db.update(schema.deployments).set({ commitHash, commitMessage }).where(eq(schema.deployments.id, deploymentId));
    await appendLog(`Commit ${commitHash} — ${commitMessage}`);

    let deployRoot = app.repoPath ? path.join(repoDir, app.repoPath) : repoDir;
    if (app.repoPath && !fs.existsSync(deployRoot)) {
      throw new Error(`repoPath "${app.repoPath}" does not exist in the repository`);
    }
    deployRoot = realInside(deployRoot, repoDir, `repoPath "${app.repoPath || '.'}"`);

    // This runs in a FORKED, detached process. The api and the runner server each
    // hydrate the stored base domain at startup; this one never did, so it
    // computed every app's environment with config.baseDomain === ''.
    //
    // Only visible when the domain came from the setup wizard — an install that
    // sets ASTRODOCK_BASE_DOMAIN in .env looks fine, which is why an audit of the
    // environment catalogue run in-process did not find it. The symptoms were an
    // empty ASTRODOCK_BASE_DOMAIN, an ASTRODOCK_APP_URL truncated to
    // "https://<slug>.", and — worst — no ASTRODOCK_AUTHORIZE_URL at all, because
    // env-compute only sets it when a domain is configured. Apps then fell back to
    // the internal address, silently reinstating the exact bug v0.0.15 fixed.
    await require('../lib/settings').applyBootstrapSettings().catch(() => {});

    const env = computeEnv(app, envVars);

    // A Node app in a container of its own, when the platform is set to build
    // them that way (runner/node-container.js). Null for the other two paths.
    let containerNode = null;
    const wasContainer = app.nodeIsolation === 'container';
    if (app.runtimeType === 'docker') {
      await deployDocker(app, deployRoot, env, { appendLog, setStatus, commitHash });
    } else if (config.deploy.nodeRuntime === 'container') {
      containerNode = await require('./node-container').deployNodeContainer(app, deployRoot, env, { appendLog, setStatus, commitHash, buildMb: room.capMb });
      // Status and the probe below look at the container from here on.
      app.nodeIsolation = 'container';
    } else {
      await deployNode(app, deployRoot, env, { appendLog, setStatus, buildMb: room.capMb });
      app.nodeIsolation = 'pm2';
    }

    // Health probe, then the question the probe cannot answer.
    //
    // The probe only asks whether *something* replies on the app's URL. A
    // previous instance that PM2 has lost track of replies perfectly well, so
    // a deploy could copy new code, watch the new process die on EADDRINUSE,
    // get a cheerful 200 from the old one, and report success. That happened
    // six times in a row before anyone noticed the running code was weeks old.
    //
    // So the supervisor gets asked too. If it says the process is errored, the
    // deploy failed, whatever the HTTP answer was.
    await setStatus('deploying');
    const healthy = await probe(app);
    await appendLog(healthy
      ? 'Health probe: app is responding'
      : `Health probe: no response after ${PROBE_ATTEMPTS}s — the app may still be starting, or it is not listening on ASTRODOCK_PORT`);

    if (app.runtimeType !== 'docker' && !(containerNode && !containerNode.hasServer)) {
      const proc = await settledStatus(app);
      const state = proc && proc.status;
      if (state !== 'online') {
        await appendLog(`Process is ${state} after ${proc.restarts || 0} restart(s) — the new code is not running.`);
        if (healthy) {
          await appendLog('Something is still answering on this address: an older instance is holding the port.');
        }
        throw new Error(`app process is ${state} after deploy`);
      }
      await appendLog(`Process online (pid ${proc.pid}, ${proc.restarts || 0} restart(s))`);
    }

    if (containerNode) await require('./node-container').promote(app, appendLog);
    else if (app.runtimeType !== 'docker' && wasContainer) await require('./node-container').demote(app, appendLog);

    if (app.runtimeType === 'docker' || containerNode) {
      const removed = pruneAppImages(app.slug, 2);
      if (removed.length) await appendLog(`Removed ${removed.length} older image(s) of this app: ${removed.join(', ')}`);
    }

    await appendLog('Deploy complete');
    await db.update(schema.deployments).set({
      status: 'success', log, commitHash, commitMessage, finishedAt: new Date()
    }).where(eq(schema.deployments.id, deploymentId));
    // Awaited (not fire-and-forget): this is a short-lived process that closes the
    // DB pool and exits below, so delivery must finish first.
    await emitEvent({
      category: 'deploy', type: 'deploy.succeeded', severity: 'info',
      appSlug: app.slug, targetType: 'app', targetId: app.slug,
      message: `Deploy of ${app.name} succeeded (${commitHash})`,
      meta: { commitHash, commitMessage, trigger: deployment.trigger, deploymentId }
    }).catch(() => {});
  } catch (err) {
    await appendLog(`ERROR: ${err.message}`);
    if (err.stderr) await appendLog(String(err.stderr));
    if (err.stdout) await appendLog(String(err.stdout));
    await db.update(schema.deployments).set({
      status: 'failed', error: redact(err.message), log, finishedAt: new Date()
    }).where(eq(schema.deployments.id, deploymentId));
    await emitEvent({
      category: 'deploy', type: 'deploy.failed', severity: 'critical',
      appSlug: app.slug, targetType: 'app', targetId: app.slug,
      message: `Deploy of ${app.name} failed: ${redact(err.message)}`,
      meta: { commitHash, commitMessage, trigger: deployment.trigger, deploymentId }
    }).catch(() => {});
  } finally {
    await close().catch(() => {});
  }
  process.exit(0);
}

// ── Node buildpack ───────────────────────────────────────────────────────────
async function deployNode(app, deployRoot, env, { appendLog, setStatus, buildMb }) {
  await setStatus('building');

  const repoDir = path.join(config.paths.repos, app.slug);
  const hasApp = fs.existsSync(path.join(deployRoot, 'app'));
  const hasServer = fs.existsSync(path.join(deployRoot, 'server'));
  const standaloneServer = !hasApp && !hasServer && fs.existsSync(path.join(deployRoot, 'server.js'));
  const standaloneApp = !hasApp && !hasServer && !standaloneServer && fs.existsSync(path.join(deployRoot, 'package.json'));

  const appSrc = hasApp ? path.join(deployRoot, 'app') : (standaloneApp ? deployRoot : null);
  const serverSrc = hasServer ? path.join(deployRoot, 'server') : (standaloneServer ? deployRoot : null);
  if (!appSrc && !serverSrc) {
    await appendLog('WARNING: no app/ or server/ (or standalone server.js/package.json) found');
  }

  // Per-app non-root identity. Build, install (incl. npm lifecycle scripts), and the
  // runtime process ALL run as this user so a malicious app can neither read the
  // platform secrets nor reach another app's files. Created before any app code runs.
  // Ids come from a high range that never includes the Docker socket's group
  // (runner/app-user.js); an app still on an old id is moved, which stops it first.
  const appUser = appUsers.nameFor(app.slug);
  const haveUseradd = canUseradd();
  let ids = null;
  if (haveUseradd) {
    try {
      const u = appUsers.ensureAppUser(app.slug, {
        beforeMove: () => { try { exec(`pm2 delete ${app.slug} 2>&1`); } catch { /* not running */ } }
      });
      if (u.moved) await appendLog(`Moved ${appUser} to user id ${u.uid}. The app was stopped for the move and starts again at the end of this deploy.`);
      ids = { uid: u.uid, gid: u.gid };
    } catch (e) { await appendLog(`(note) per-app user unavailable, building as runner user: ${e.message}`); }
  }

  // Losing the per-app user is a security downgrade, not a footnote. Build and
  // install commands come from the repo and from app.buildCommand, so without it
  // they run as the runner process user — inside a container holding the Docker
  // socket. That was a line in a deploy log nobody reads; it is now an event, so
  // it reaches Activity and whatever notification rules exist.
  if (!ids) {
    await appendLog('WARNING: building WITHOUT a per-app user — app build commands run with the runner\'s own privileges.');
    require('../lib/events').emitEvent({
      category: 'system', type: 'deploy.unsandboxed_build', severity: 'critical',
      targetType: 'app', targetId: app.slug,
      message: `Built "${app.slug}" without a per-app user — its build commands ran with the runner's privileges`,
      meta: { app: app.slug, useraddAvailable: haveUseradd },
      dedupeKey: `deploy:unsandboxed:${app.slug}`, dedupeWindowMs: 6 * 3600 * 1000
    }).catch(() => {});
  }

  // The build env is the app's OWN computed env ONLY (no platform stack secrets like
  // the Postgres superuser pw, object-store master key, or ASTRODOCK_SECRET_KEY — those
  // live in process.env but must never reach app build/install code). npm cache → app HOME.
  const appHome = path.join(config.paths.apps, `${app.slug}.home`);
  fs.mkdirSync(appHome, { recursive: true });
  if (ids) { try { exec(`chown -R ${appUser}:${appUser} "${appHome}"`); exec(`chmod 700 "${appHome}"`); } catch { /* best effort */ } }
  const buildEnv = { PATH: process.env.PATH, HOME: appHome, NODE_ENV: config.env, npm_config_cache: path.join(appHome, '.npm'), ...env };

  // npm ci needs a lockfile; fall back to npm install when there isn't one
  const installCmd = (dir, prod) => {
    const ci = fs.existsSync(path.join(dir, 'package-lock.json'));
    // --include=dev is not redundant: the build env sets NODE_ENV=production (apps
    // need it at runtime), and npm honours that by skipping devDependencies even
    // when you did not ask it to. A frontend with its build tool in
    // devDependencies — which is where vite, esbuild and tsc normally live — then
    // failed with "vite: not found". Say which one is wanted so the environment
    // cannot decide it for us.
    return ci
      ? `npm ci${prod ? ' --omit=dev' : ' --include=dev'}`
      : `npm install${prod ? ' --omit=dev' : ' --include=dev'}`;
  };
  // Run an app-supplied command (install/build) as the unprivileged app user, with the
  // scrubbed build env, within its share of the server's memory (build-guard.js).
  function runAsApp(cwd, command, label) {
    return guard.runGuarded(command, { cwd, env: buildEnv, ids, capMb: buildMb, timeoutMs: config.deploy.buildTimeoutMs, label });
  }
  // Copies OUT of the app's tree run as the app user too. The app owns that tree
  // and can swap a folder for a link between a check and a copy; as root, the
  // copy would then pull in another app's files. As the app, it can only copy
  // what the app could already read.
  function rsyncAsApp(args) {
    return execFileSync('rsync', args, { encoding: 'utf8', timeout: 300000, ...(ids || {}) });
  }

  // the app user must own the build tree it writes into
  if (ids) { try { exec(`chown -R ${appUser}:${appUser} "${repoDir}"`); } catch { /* best effort */ } }

  // Set when a built frontend is staged and waiting to go live; called once the
  // server side has actually started, so the two halves change over together.
  let publishFrontend = null;

  // frontend
  if (appSrc) {
    await appendLog('Installing frontend deps…');
    await appendLog(await runAsApp(appSrc, `${installCmd(appSrc, false)} 2>&1`, 'Installing frontend deps') || 'deps installed');
    await appendLog(`Building frontend (${app.buildCommand})…`);
    await appendLog(await runAsApp(appSrc, `${app.buildCommand} 2>&1`, 'The frontend build') || 'build complete');

    let distDir = path.join(appSrc, 'dist');
    const staticPath = path.join(config.paths.static, app.slug);
    if (fs.existsSync(distDir)) {
      distDir = realInside(distDir, repoDir, 'dist/');
      // Build into a staging directory, don't publish it yet. The frontend used to
      // land here directly, several minutes before the server was restarted — so a
      // failure anywhere in between left the new UI live against the old API, with
      // nothing anywhere saying the two halves had come apart. Now the swap happens
      // after the server is up, below.
      const incoming = `${staticPath}.incoming`;
      exec(`rm -rf "${incoming}"`);
      fs.mkdirSync(incoming, { recursive: true });
      if (ids) fs.chownSync(incoming, ids.uid, ids.gid);
      await appendLog(`Staging frontend → ${staticPath}`);
      // --no-links: links inside dist/ are dropped. Caddy serves this folder from its
      // own container, where a link could point at its certificates and config.
      // Owned by root and not writable by anyone else: kept as the app user, the
      // running app could add a link here later, after this copy, and Caddy would
      // serve whatever it pointed at.
      rsyncAsApp(['-a', '--no-links', '--delete', `${distDir}/`, `${incoming}/`]);
      // Then root takes it over: owner first, so nothing the app runs can add to
      // it any more, then modes, then any link that appeared in between is removed.
      exec(`chown -R root:root "${incoming}"`);
      exec(`chmod -R u=rwX,go=rX "${incoming}"`);
      exec(`find "${incoming}" -type l -delete`);
      publishFrontend = () => {
        const old = `${staticPath}.previous`;
        exec(`rm -rf "${old}"`);
        if (fs.existsSync(staticPath)) exec(`mv "${staticPath}" "${old}"`);
        exec(`mv "${incoming}" "${staticPath}"`); // root → static (served publicly)
        exec(`rm -rf "${old}"`);
      };
    } else {
      await appendLog('WARNING: no dist/ after build');
    }
  }

  // server
  if (serverSrc) {
    await setStatus('deploying');
    const apiPath = path.join(config.paths.apps, app.slug);
    fs.mkdirSync(apiPath, { recursive: true });
    if (ids) fs.chownSync(apiPath, ids.uid, ids.gid);
    await appendLog(`Copying server → ${apiPath}`);
    const serverReal = realInside(serverSrc, repoDir, 'server/');
    // --safe-links: keep links that stay inside the tree, drop any that point out.
    rsyncAsApp(['-a', '--safe-links', '--delete', '--exclude=.env', '--exclude=node_modules', `${serverReal}/`, `${apiPath}/`]);
    if (ids) { try { exec(`chown -R ${appUser}:${appUser} "${apiPath}"`); } catch { /* best effort */ } }
    await appendLog('Installing server deps…');
    await appendLog(await runAsApp(apiPath, `${installCmd(apiPath, true)} 2>&1`, 'Installing server deps') || 'server deps installed');

    // PM2 ecosystem with the RUNTIME env. Blank any platform-only ASTRODOCK_* not in the
    // app's env so the runner's own secrets never leak into the running process either.
    const ecosystemEnv = { ...env, NODE_ENV: config.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('ASTRODOCK_') && !(key in ecosystemEnv)) ecosystemEnv[key] = '';
    }

    const appCfg = { name: app.slug, script: 'server.js', cwd: apiPath, log_date_format: 'YYYY-MM-DD HH:mm:ss', env: ecosystemEnv };
    if (ids) { appCfg.uid = appUser; appCfg.gid = appUser; }
    // The PM2 config lives outside the app's tree, as JSON, owned by root. It used
    // to be a .js file in the app's own directory, handed to the app user and then
    // loaded by root's `pm2 start`, which runs a .js config as code: anything the
    // app had running could rewrite it in between. JSON is read, never run, and
    // the app cannot reach this folder at all.
    const ecosystemPath = appConfigFile(app.slug, 'pm2.json');
    fs.rmSync(ecosystemPath, { force: true });
    fs.writeFileSync(ecosystemPath, JSON.stringify({ apps: [appCfg] }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    // The old in-tree config held the app's secrets in a file the app owns.
    for (const old of ['ecosystem.config.js', 'ecosystem.config.cjs']) fs.rmSync(path.join(apiPath, old), { force: true });

    if (ids) {
      // dirs 700, owned by the app user: no cross-app reads
      try {
        exec(`chmod 700 "${apiPath}" "${repoDir}"`);
      } catch (e) { await appendLog(`(note) could not lock down app dir: ${e.message}`); }
    }

    await appendLog(`(Re)starting PM2 process "${app.slug}"${ids ? ` as ${appUser}` : ''}`);
    try { exec(`pm2 delete ${app.slug} 2>&1`); } catch { /* not running yet */ }
    await appendLog(exec(`pm2 start "${ecosystemPath}" 2>&1`) || 'started');
    try { exec('pm2 save 2>&1'); } catch { /* ignore */ } // #5: persist for resurrect on restart
  } else if (ids) {
    try { exec(`chmod 700 "${repoDir}"`); } catch { /* best effort */ }
  }

  // Everything that could fail has now run. Put the new frontend live.
  if (publishFrontend) {
    await appendLog('Publishing frontend');
    publishFrontend();
  }
}

let _useradd;
function canUseradd() {
  if (_useradd !== undefined) return _useradd;
  try { execSync('command -v useradd', { stdio: 'ignore' }); _useradd = true; }
  catch { _useradd = false; }
  return _useradd;
}

// ── Dockerfile (sibling container) ─────────────────────────────────────────────

// Every Dockerfile deploy builds a new image tagged with its commit, and nothing
// ever removed the old ones, so a frequently deployed app slowly filled the disk.
// Keep the newest `keep` (the one now running and the one before it); a rollback
// rebuilds from its commit, so older images are only ever disk. Called after a
// deploy has succeeded, never before. A failure here is logged, not fatal: the
// deploy itself has already worked.
function pruneAppImages(slug, keep) {
  let rows;
  try {
    rows = exec(`docker images "app-${slug}" --format '{{.Tag}}\t{{.CreatedAt}}'`)
      .split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => { const [tag, created] = l.split('\t'); return { tag, created }; });
  } catch { return []; }
  const removed = [];
  for (const tag of require('../lib/images').appTagsToRemove(rows, keep)) {
    try { exec(`docker rmi "app-${slug}:${tag}" 2>&1`); removed.push(tag); }
    catch { /* in use, or already gone */ }
  }
  return removed;
}
async function deployDocker(app, deployRoot, env, { appendLog, setStatus, commitHash }) {
  await setStatus('building');
  const tag = `app-${app.slug}:${commitHash || 'latest'}`;
  const dockerfile = app.dockerfile || 'Dockerfile';

  // Read by the Docker CLI as root; a Dockerfile linked to another app's files
  // would echo their lines back in the build errors.
  const dockerfilePath = realInside(path.join(deployRoot, dockerfile), deployRoot, `Dockerfile "${dockerfile}"`);
  await appendLog(`docker build -t ${tag} (${dockerfile})`);
  await appendLog(exec(`docker build -f "${dockerfilePath}" -t "${tag}" "${deployRoot}" 2>&1`, { timeout: config.deploy.dockerBuildTimeoutMs }) || 'build complete');

  await setStatus('deploying');
  // env-file (contains secrets) — written to the app's apps-dir, locked down
  const apiPath = path.join(config.paths.apps, app.slug);
  fs.mkdirSync(apiPath, { recursive: true });
  // Kept out of the app's folder, which the file browser reads.
  const envFile = appConfigFile(app.slug, 'docker.env');
  fs.rmSync(path.join(apiPath, '.docker.env'), { force: true });
  fs.rmSync(envFile, { force: true });
  const envText = Object.entries(env).map(([k, v]) => `${k}=${String(v).replace(/\n/g, ' ')}`).join('\n') + '\n';
  fs.writeFileSync(envFile, envText, { flag: 'wx', mode: 0o600 });

  const name = `app-${app.slug}`;
  // Ask Docker which network we are on rather than trusting a configured name —
  // see runner/network.js. Getting this wrong produces an app that starts fine and
  // then cannot reach its own database.
  const network = await require('./network').resolveDockerNetwork();
  try { exec(`docker rm -f ${name} 2>&1`); } catch { /* not running */ }
  await appendLog(`docker run ${name} on network ${network}`);
  await appendLog(exec(
    // no-new-privileges stops setuid binaries in the image from raising privileges;
    // the pid cap stops a fork bomb from taking the host down with it.
    `docker run -d --name ${name} --network ${network} --restart unless-stopped`
    + ` ${require('../lib/isolation').dockerLimitArgs(app).join(' ')}`
    + ` --security-opt no-new-privileges --pids-limit 1024`
    // NET_RAW lets a process forge packets on the shared network (ARP spoofing
    // toward the api and runner); MKNOD and AUDIT_WRITE are not needed by apps.
    // The rest of Docker's defaults stay, since many images switch users at start.
    + ' --cap-drop NET_RAW --cap-drop MKNOD --cap-drop AUDIT_WRITE'
    // Container logs are otherwise kept forever, and an app that logs a lot fills
    // the disk for everyone.
    + ' --log-opt max-size=10m --log-opt max-file=3'
    + ` --env-file "${envFile}" "${tag}" 2>&1`
  ) || 'container started');
}

// ── health probe (unified) ─────────────────────────────────────────────────────
// Give the app a moment to bind before deciding it is not there.
//
// This used to fire once, immediately after the process was started, so a healthy
// app that took a second to listen was reported as "no response yet" — which is
// to say: almost always. The line was there to reassure, and instead it made
// every successful deploy look doubtful.
const PROBE_ATTEMPTS = 10;

// How long to let the supervisor make up its mind.
//
// pm2 reports a process as `stopped` for a moment while it is still spawning, so
// a single instantaneous read races it. The read is retried until it settles, and
// `online` has to hold twice in a row: a crash loop passes through `online` on
// its way back down, and catching it there is how a dying app looks healthy.
const SETTLE_ATTEMPTS = 12;
const SETTLE_WAIT_MS = 1000;

async function settledStatus(app) {
  let last = { status: 'unknown', restarts: 0, pid: null };
  let onlineRuns = 0;
  for (let i = 0; i < SETTLE_ATTEMPTS; i++) {
    // NB: the app object, not app.slug. appStatus() reads app.runtimeType to
    // decide between pm2 and docker, so a slug string sent here looked up a
    // process named `undefined`, found nothing, and returned the not-found
    // default of `stopped` with 0 restarts. Every Node deploy therefore ended
    // in "app process is stopped after deploy" while the app ran perfectly:
    // eight in a row before anyone read the log closely. The guard was written
    // to stop a deploy reporting success over stale code and managed to invert
    // itself.
    last = processControl.appStatus(app) || last;
    if (last.status === 'online') {
      if (++onlineRuns >= 2) return last;
    } else {
      onlineRuns = 0;
      // An app that has already burned through its restarts is not going to
      // settle, and waiting the full window tells nobody anything.
      if (last.status === 'errored' && (last.restarts || 0) > 3) return last;
    }
    await new Promise((r) => setTimeout(r, SETTLE_WAIT_MS));
  }
  return last;
}
const PROBE_GAP_MS = 1000;

function probeOnce(app) {
  const http = require('http');
  const host = require('../lib/isolation').inContainer(app) ? `app-${app.slug}` : 'localhost';
  return new Promise((resolve) => {
    const req = http.get({ host, port: app.port, path: '/health', timeout: 3000 }, (res) => {
      res.resume();
      resolve(true); // any HTTP response means the process is up
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function probe(app) {
  for (let i = 0; i < PROBE_ATTEMPTS; i++) {
    if (await probeOnce(app)) return true;
    if (i < PROBE_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, PROBE_GAP_MS));
  }
  return false;
}

if (require.main === module) {
  run().catch((err) => { console.error('deploy worker crashed:', err); process.exit(1); });
}

module.exports = { checkDeployInputs, SAFE };
