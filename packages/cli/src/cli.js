'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { validate } = require('@astrodock/schema');
const { makeClient } = require('./client');
const { cmdPages } = require('./pages');
const { cmdFeedback, cmdWork } = require('./feedback');
const { filesToUpload } = require('./upload-files');
const { requestWithApproval, PENDING_EXIT } = require('./approval');
const { loadCredentials, readGlobalCredentials, writeGlobalCredentials, globalCredFile } = require('./credentials');
const { cmdLogin } = require('./login');
const { cmdServer } = require('./server');
const { cmdArtifacts } = require('./artifacts');

const USAGE = `astrodock — drive an Astrodock platform from an app repo

Usage:
  astrodock <command> [options]

Commands:
  login [--url URL] [--no-browser] [--global]
                                       Get a key: opens a page to approve it, saves .env.astrodock
                                       (--global: saves the shared agent key instead, see below)
  whoami                               Which key this is, where it came from, what it may do
  apply [--file app.json] [--prune] [--no-wait]
                                       Create/update the app from app.json, connect repo, provision
  deploy [slug] [--local]              Trigger a deploy (--local uploads the working dir, no GitHub)
  deploy:watch [slug] [--local] [--id <id>]  Trigger (or attach to) a deploy and stream its log until done
  status [slug]                        Show the app's process status
  restart [slug]                       Restart the app with its current variables. Builds nothing
  logs [slug] [--lines N]              Print recent app logs
  set-secret <KEY> [value] [slug]      Set an env var value (asks for it, hidden, if omitted;
                                       or pipe it in)
  apps                                 List apps
  users [slug]                         People who can sign in (to one app, or all)
  users grant <email|me> [slug] [--no-wait]
                                       Let someone sign in to the app. "me" is the person the key
                                       acts for. An existing account needs that person's approval
  users invite <email> [slug] [--name N]
                                       Make an account and print an invite link
  domains [slug]                       Custom domains and the DNS records each needs
  domains add <hostname> [slug] [--no-wait]
                                       Put the app on a domain (needs approval)
  domains verify <hostname> [slug]     Check its DNS and turn it on
  credentials:global                   Save the key in use as the shared agent key
  artifacts <sub> …                    Mini apps with their own data, shared by email
                                       (astrodock artifacts help for the list)
  pages push <dir|file> [options]      Publish a document / static bundle / file share to Pages
  pages list                           List pages
  pages rm <pageId>                    Delete a page
  feedback <sub> <app> …               User feedback: list, show, note, reply, send, status, link
  work <sub> <app> …                   Work items: list, show, new, status, relate
  server disk                          What the server's disk holds
  server free-space                    Remove old images and build cache
  server run "<command>"               Run a command as root on the server (needs a
                                       server:exec key: owner-made, 24-hour)
  help                                 Show this help
  version                              Print the CLI version

pages push options:
  --title T                            Page title (defaults to the dir/file name)
  --access public|passkey|platform     Access mode (default public)
  --generate-passkey | --passkey K     Protect with a generated or chosen passkey
  --data shared|per-user               Enable the per-page saved-data blob
  --entry FILE                         Entry file (default index.html, else the only/-first file)
  --page-id ID                         Update an existing page instead of creating one
  --quiet                              Print only the resulting URL

feedback and work:
  feedback list <app> [--status S]     What people have reported
  feedback show <app> F-12             One item, both threads
  feedback note <app> F-12 "…"         An internal note. The user never sees it
  feedback reply <app> F-12 "…"        A message the user reads. Held as a draft
                                       unless the key has feedback:reply
  feedback send <app> F-12 <msg-id>    Send a held draft
  feedback status <app> F-12 shipped   new|under_review|planned|in_progress|shipped|answered|declined
  feedback link <app> F-12 I-45        Say this report produced that work item
  work new <app> "<title>" [--type bug] [--priority P1] [--area billing]
  work status <app> I-45 done          open|in_progress|done|wont_do
  work relate <app> I-45 I-12 [--kind blocks]

login:
  With --url, or with a key already set up, signs in to that platform.
  With neither, starts at the hosted service (sign up or sign in there).
  A person approves the key in the browser with a passkey or authenticator code.
  Creating an app, giving an app someone who already has an account, and adding
  a custom domain also ask for that approval; the CLI prints the link and waits.
  With --no-wait it prints the link and exits with status 3 instead; run the
  same command again once it is approved.
  The person approving an every-app key can let it create some new apps without
  asking. Whoever approves a new app (or allowed it) can sign in to it.

Environment:
  ASTRODOCK_URL     Base URL of the admin host, e.g. https://admin.example.com
  ASTRODOCK_TOKEN   A scoped API token (tk_...) or an admin JWT
  Both may instead live in .env.astrodock in the app repo root (KEY=VALUE lines,
  gitignored — the CLI refuses to run if git tracks it). Environment variables
  win when both are set. Scope one token per app, as tightly as possible.
  With neither, the shared agent key is used:
    ~/.config/agent-keys/credentials/astrodock.json (0600; written by
    login --global or credentials:global; ASTRODOCK_CREDENTIALS_FILE overrides)

app.json is read from the current directory (or --file). Secret VALUES never go in app.json.`;

// Flags that never take a value.
//
// Without this list, `--draft "Fixed"` sets draft to "Fixed" and eats the
// message, because the parser cannot tell a flag's value from the next word.
// The same bug was already reachable as `astrodock deploy --local myapp`, which
// silently deployed the wrong thing. A flag that means "and also do X" has no
// value to take, so say so.
const BOOLEAN_FLAGS = new Set([
  'local', 'prune', 'quiet', 'generate-passkey', 'help', 'h', 'version', 'v',
  'draft', 'remove', 'no-browser', 'no-notify', 'clear', 'no-wait', 'global'
]);

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

function readManifest(file) {
  const p = path.resolve(file || 'app.json');
  if (!fs.existsSync(p)) throw new Error(`app.json not found at ${p}`);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { throw new Error(`app.json is not valid JSON: ${e.message}`); }
  const { valid, errors } = validate(manifest);
  if (!valid) throw new Error(`app.json failed validation:\n  - ${errors.join('\n  - ')}`);
  return manifest;
}

function slugFromArgsOrManifest(positional, flags) {
  if (positional[0]) return positional[0];
  try { return readManifest(flags.file).slug; } catch { return null; }
}

// At a terminal, ask for the value without showing it. Before this, a value
// left off at a terminal was refused at once ("no value provided"), and the
// help said it was "read from stdin", which nobody at a prompt could act on.
function promptHidden(question) {
  return new Promise((resolve) => {
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    let muted = false;
    rl._writeToOutput = (str) => { if (!muted) process.stderr.write(str); };
    rl.question(question, (answer) => { rl.close(); process.stderr.write('\n'); resolve(answer.trim()); });
    muted = true;
  });
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data.trim()));
  });
}

function die(msg, code = 1) { console.error(`error: ${msg}`); process.exit(code); }

const noWait = (flags) => !!flags['no-wait'];

async function cmdApply(client, flags) {
  const manifest = readManifest(flags.file);
  // Creating an app may need a person's approval; this prints the link and waits.
  const { status, json } = await requestWithApproval(client, 'POST', '/admin/apps/apply', { manifest, prune: !!flags.prune },
    { browser: !flags['no-browser'], wait: !noWait(flags) });
  if (status >= 400) {
    if (json?.errors) die(`${json.error}\n  - ${json.errors.map((e) => (typeof e === 'string' ? e : `${e.path}: ${e.message}`)).join('\n  - ')}`);
    die(json?.error || `apply failed (${status})`);
  }
  const where = json.app?.url || `${manifest.subdomain}.<domain>`;
  console.log(`${json.created ? 'Created' : 'Updated'} "${manifest.slug}" (${where})`);
  // The app gets its secret as ASTRODOCK_APP_SECRET from the platform, so there
  // is nothing to copy. Printing it put it in every agent's session log.
  if (json.appSecret) console.log('  app secret created; the app receives it as ASTRODOCK_APP_SECRET (not shown)');
  if (json.accessGrantedTo) console.log(`  ${json.accessGrantedTo} can sign in to it`);
  if (json.allowanceLeft !== undefined) console.log(`  used one of this key's approved new apps (${json.allowanceLeft} left)`);
  for (const u of json.redirectUris || []) console.log(`  sign-in callback: ${u}`);
  if (json.repoConnected) console.log('  repo connected (webhook created)');
  if (json.repoError) console.log(`  repo connect skipped: ${json.repoError}`);
  for (const r of json.provision || []) console.log(`  · ${r}`);
}

// Tar the working dir (minus heavy/secret bits) and upload it for a non-GitHub deploy.
// What goes in is decided by src/upload-files.js, not by tar excludes.
async function localDeploy(client, slug) {
  const cwd = process.cwd();
  const files = filesToUpload(cwd);
  if (!files.length) die('nothing to upload in this directory');
  // A private temp directory, so another local user cannot pre-create or read
  // the archive at a predictable path.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrodock-'));
  const tmp = path.join(tmpDir, 'upload.tgz');
  const list = path.join(tmpDir, 'files');
  fs.writeFileSync(list, files.join('\0'));
  try {
    // COPYFILE_DISABLE stops macOS bsdtar from inventing AppleDouble ._* entries
    // for extended attributes. Without it a Mac upload sprouts a ._ twin of every
    // file, and a static build happily publishes them as pages — this was the
    // "server reports 60 pages, the same tree reports 30 locally" mystery.
    execFileSync('tar', ['czf', tmp, '-C', cwd, '--null', '-T', list],
      { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    die(`could not create upload archive (is tar installed?): ${e.message}`);
  }
  const buf = fs.readFileSync(tmp);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // Ask before uploading. The required-variable gate runs in the deploy worker,
  // which only starts once the whole archive has been sent — so a blocked deploy
  // used to upload a hundred megabytes and then refuse. The check is one small
  // request and the answer is the same.
  try {
    const pre = await client.request('GET', `/admin/apps/${slug}`);
    const missing = pre?.json?.app?.missingRequired || pre?.json?.missingRequired;
    if (Array.isArray(missing) && missing.length) {
      console.error('Deploy blocked — set these first (astrodock set-secret KEY):');
      for (const m of missing) console.error(`  - ${m.key || m} ${m.reason ? `(${m.reason})` : ''}`);
      process.exit(2);
    }
  } catch { /* the server will say so after the upload if this could not be checked */ }

  console.log(`Uploading ${(buf.length / 1024).toFixed(0)} KB for "${slug}"…`);
  const { status, json } = await client.uploadRaw(`/admin/apps/${slug}/deploy-local`, buf);
  if (status === 422 && json?.missing) {
    console.error('Deploy blocked — set these first (astrodock set-secret KEY):');
    for (const m of json.missing) console.error(`  - ${m.key} (${m.reason})`);
    process.exit(2);
  }
  if (status >= 400) die(json?.error || `local deploy failed (${status})`);
  console.log(`Local deploy triggered for "${slug}" (deployment ${json.deploymentId})`);
  return json.deploymentId;
}

async function cmdDeploy(client, positional, flags) {
  const slug = slugFromArgsOrManifest(positional, flags);
  if (!slug) die('no slug (pass one or run from an app.json directory)');
  if (flags.local) return localDeploy(client, slug);
  const { status, json } = await client.request('POST', `/admin/apps/${slug}/deploy`);
  if (status === 422 && json?.missing) {
    console.error(`Deploy blocked — set these first (astrodock set-secret KEY):`);
    for (const m of json.missing) console.error(`  - ${m.key} (${m.reason})`);
    process.exit(2);
  }
  if (status >= 400) die(json?.error || `deploy failed (${status})`);
  console.log(`Deploy triggered for "${slug}" (deployment ${json.deploymentId})`);
  return json.deploymentId;
}

async function pollDeploy(client, slug, id) {
  let lastLen = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { status, json } = await client.request('GET', `/admin/apps/${slug}/deployments/${id}`);
    if (status >= 400) die(json?.error || `cannot read deployment (${status})`);
    const d = json.deployment;
    const log = d.log || '';
    if (log.length > lastLen) { process.stdout.write(log.slice(lastLen)); lastLen = log.length; }
    if (d.status === 'success') { console.log(`\n✓ deploy ${d.status} (${d.commitHash || ''})`); return 0; }
    if (d.status === 'failed') { console.error(`\n✗ deploy failed: ${d.error || 'see log'}`); return 1; }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function cmdDeployWatch(client, positional, flags) {
  const slug = slugFromArgsOrManifest(positional, flags);
  if (!slug) die('no slug (pass one or run from an app.json directory)');
  let id = flags.id;
  if (!id) id = await cmdDeploy(client, [slug], flags);
  if (!id) process.exit(1);
  const code = await pollDeploy(client, slug, id);
  process.exit(code);
}

async function cmdStatus(client, positional, flags) {
  const slug = slugFromArgsOrManifest(positional, flags);
  if (!slug) die('no slug');
  const { status, json } = await client.request('GET', `/admin/apps/${slug}/status`);
  if (status >= 400) die(json?.error || `status failed (${status})`);
  console.log(JSON.stringify(json, null, 2));
}

async function cmdLogs(client, positional, flags) {
  const slug = slugFromArgsOrManifest(positional, flags);
  if (!slug) die('no slug');
  const lines = flags.lines || 100;
  const { status, json } = await client.request('GET', `/admin/apps/${slug}/logs?lines=${lines}`);
  if (status >= 400) die(json?.error || `logs failed (${status})`);
  console.log(json.logs || '(no logs)');
}

async function cmdSetSecret(client, positional) {
  const key = positional[0];
  if (!key) die('usage: astrodock set-secret <KEY> [value] [slug]');
  let value = positional[1];
  let slug = positional[2];
  if (value === undefined) value = process.stdin.isTTY ? await promptHidden(`Value for ${key} (hidden): `) : await readStdin();
  if (!value) die('no value provided (pass it as an argument, type it when asked, or pipe it in)');
  if (!slug) slug = slugFromArgsOrManifest([], {});
  if (!slug) die('no slug (pass as the 3rd argument or run from an app.json directory)');
  const { status, json } = await client.request('PUT', `/admin/apps/${slug}/env/${key}`, { value });
  if (status >= 400) die(json?.error || `set-secret failed (${status})`);
  console.log(`Set ${key} for "${slug}".`);
  // An older platform has no answer here, and an app that is not running has
  // nothing to restart.
  const pending = await client.request('GET', `/admin/apps/${slug}/env/pending`).catch(() => null);
  const p = pending && pending.status === 200 && pending.json ? pending.json : {};
  if ((p.rebuild || []).includes(key)) console.log(`The running app still has the old value. ${key} is compiled in when the app is built, so it needs a deploy.`);
  else if ((p.restart || []).includes(key)) console.log(`The running app still has the old value. To load it: astrodock restart ${slug}`);
}

async function cmdRestart(client, positional, flags) {
  const slug = slugFromArgsOrManifest(positional, flags);
  if (!slug) die('no slug (pass one or run from an app.json directory)');
  const { status, json } = await client.request('POST', `/admin/apps/${slug}/restart`);
  if (status === 422 && json?.missing) {
    console.error('Not restarted — set these first (astrodock set-secret KEY):');
    for (const m of json.missing) console.error(`  - ${m.key} (${m.reason})`);
    process.exit(2);
  }
  if (status >= 400) die(json?.error || `restart failed (${status})`);
  if (json?.loaded?.length) console.log(`New values loaded: ${json.loaded.join(', ')}`);
  if (json?.rebuild?.length) console.log(`Still needs a deploy: ${json.rebuild.join(', ')} (compiled in when the app is built)`);
  if (json?.reloaded === false) console.log('Restarted with the variables from the last deploy. Deploy once on this version of Astrodock, and a restart will load new ones.');
  // A process that dies on start is reported as running for a moment first.
  let proc = null;
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    proc = (await client.request('GET', `/admin/apps/${slug}/status`)).json;
    if (proc?.status === 'errored') break;
  }
  if (proc?.status !== 'online') die(`"${slug}" was restarted, but it is ${proc?.status || 'not reporting'}. See: astrodock logs ${slug}`);
  console.log(`Restarted "${slug}". It is running.`);
}

async function cmdApps(client) {
  const { status, json } = await client.request('GET', '/admin/apps');
  if (status >= 400) die(json?.error || `list failed (${status})`);
  for (const a of json.apps) {
    console.log(`${a.slug.padEnd(20)} ${a.subdomain.padEnd(16)} ${a.runtime.type.padEnd(7)} db:${a.database.mode} storage:${a.storage.mode} ${a.provisioned ? 'provisioned' : 'unprovisioned'}`);
  }
}

// ── whoami ───────────────────────────────────────────────────────────────────
async function cmdWhoami(client) {
  let creds = {};
  try { creds = loadCredentials(); } catch { creds = {}; }
  const { status, json } = await client.request('GET', '/whoami');
  if (status >= 400) die(json?.error || `whoami failed (${status})`);
  if (json.kind === 'key') {
    console.log(`Key:         ${json.name}`);
    console.log(`From:        ${creds.source || 'not known'}`);
    console.log(`Apps:        ${Array.isArray(json.apps) ? json.apps.join(', ') : 'every app'}`);
    console.log(`Acts for:    ${json.authorizedBy || 'nobody recorded'}`);
    console.log(`Expires:     ${json.expiresAt ? String(json.expiresAt).slice(0, 10) : 'never'}`);
    if (json.appAllowance) console.log(`New apps:    ${json.appAllowance} more without asking`);
    console.log(`Can:         ${json.scopes.join(', ')}`);
  } else {
    console.log(`Person:      ${json.email} (${json.roleLabel || json.role})`);
  }
}

// ── users ────────────────────────────────────────────────────────────────────
async function findUser(client, email) {
  const { status, json } = await client.request('GET', '/admin/users');
  if (status >= 400) die(json?.error || `could not list people (${status})`);
  const want = String(email).toLowerCase().trim();
  return (json.users || []).find((u) => String(u.email).toLowerCase() === want) || null;
}

async function cmdUsers(client, positional, flags) {
  const sub = positional[0];
  if (sub === 'grant') {
    const who = positional[1];
    if (!who) die('usage: astrodock users grant <email|me> [slug]');
    const slug = slugFromArgsOrManifest(positional.slice(2), flags);
    if (!slug) die('no slug (pass it after the email, or run from an app.json directory)');
    let id;
    let label = who;
    if (who === 'me') {
      const me = await client.request('GET', '/whoami');
      if (me.status >= 400) die(me.json?.error || `whoami failed (${me.status})`);
      id = me.json.authorizedById;
      label = me.json.authorizedBy || 'the person this key acts for';
      if (!id) die('This key does not record who it acts for. Use an email address instead.');
    } else {
      const user = await findUser(client, who);
      if (!user) {
        die(`No account for ${who} that this key can see. To make one, run: astrodock users invite ${who} ${slug}`);
      }
      id = user.id;
    }
    const { status, json } = await requestWithApproval(client, 'PUT', `/admin/users/${id}/access/${slug}`, {},
      { browser: !flags['no-browser'], wait: !noWait(flags) });
    if (status >= 400) die(json?.error || `grant failed (${status})`);
    console.log(`${label} can sign in to "${slug}".`);
    return;
  }
  if (sub === 'invite') {
    const email = positional[1];
    if (!email) die('usage: astrodock users invite <email> [slug] [--name N]');
    const slug = slugFromArgsOrManifest(positional.slice(2), flags);
    if (!slug) die('no slug (pass it after the email, or run from an app.json directory)');
    const body = { email, appId: slug, ...(flags.name ? { name: String(flags.name) } : {}) };
    const { status, json } = await requestWithApproval(client, 'POST', '/admin/users/invite', body,
      { browser: !flags['no-browser'], wait: !noWait(flags) });
    if (status >= 400) die(json?.error || `invite failed (${status})`);
    console.log(`${json.existingUser ? 'Existing account' : 'New account'} ${email} for "${slug}".`);
    console.log(`Invite link (send it to them): ${json.url}`);
    return;
  }
  if (sub && sub !== 'list' && positional.length > 1) die('usage: astrodock users [slug] | users grant … | users invite …');
  const slug = sub && sub !== 'list' ? sub : positional[1];
  const { status, json } = await client.request('GET', '/admin/users');
  if (status >= 400) die(json?.error || `could not list people (${status})`);
  const rows = (json.users || []).filter((u) => !slug || (u.appAccess || []).includes(slug) || u.operatorRole);
  for (const u of rows) {
    const role = u.operatorRole ? ` (${u.operatorRole})` : '';
    console.log(`${String(u.email).padEnd(34)} ${(u.appAccess || []).join(', ') || '-'}${role}`);
  }
  if (!rows.length) console.log('(nobody)');
}

// ── domains ──────────────────────────────────────────────────────────────────
function printRecords(d) {
  for (const r of d.records || []) console.log(`    ${String(r.type).padEnd(6)} ${String(r.name).padEnd(36)} ${r.value}`);
}

async function cmdDomains(client, positional, flags) {
  const sub = positional[0];
  if (sub === 'add' || sub === 'verify') {
    const hostname = positional[1];
    if (!hostname) die(`usage: astrodock domains ${sub} <hostname> [slug]`);
    const slug = slugFromArgsOrManifest(positional.slice(2), flags);
    if (!slug) die('no slug (pass it after the hostname, or run from an app.json directory)');
    if (sub === 'add') {
      const { status, json } = await requestWithApproval(client, 'POST', `/admin/apps/${slug}/domains`, { hostname },
        { browser: !flags['no-browser'], wait: !noWait(flags) });
      if (status >= 400) die(json?.error || `could not add the domain (${status})`);
      console.log(`Added ${json.domain.hostname} to "${slug}". Add these DNS records, then run: astrodock domains verify ${json.domain.hostname}`);
      printRecords(json.domain);
      return;
    }
    const list = await client.request('GET', `/admin/apps/${slug}/domains`);
    if (list.status >= 400) die(list.json?.error || `could not list domains (${list.status})`);
    const d = (list.json.domains || []).find((x) => x.hostname === String(hostname).toLowerCase());
    if (!d) die(`${hostname} is not on "${slug}". Add it first: astrodock domains add ${hostname}`);
    const { status, json } = await client.request('POST', `/admin/apps/${slug}/domains/${d.id}/verify`);
    if (status >= 400) die(json?.error || `verify failed (${status})`);
    if (json.verified) console.log(`${hostname} is verified and live.`);
    else { console.log(json.error || 'Not verified yet.'); printRecords(json.domain); process.exitCode = 1; }
    return;
  }
  const slug = slugFromArgsOrManifest(sub ? [sub] : [], flags);
  if (!slug) die('no slug');
  const { status, json } = await client.request('GET', `/admin/apps/${slug}/domains`);
  if (status >= 400) die(json?.error || `could not list domains (${status})`);
  if (!json.domains?.length) { console.log('(no custom domains)'); return; }
  for (const d of json.domains) {
    console.log(`${d.hostname}  ${d.status}${d.isPrimary ? '  primary' : ''}`);
    if (d.status !== 'active') printRecords(d);
  }
}

// ── the shared agent key ─────────────────────────────────────────────────────
// Copies the key this command is using (from .env.astrodock or the environment)
// into the shared file, so an agent in any folder can use it. The key itself is
// never printed.
async function cmdCredentialsGlobal(client) {
  const creds = loadCredentials();
  if (!creds.ASTRODOCK_URL || !creds.ASTRODOCK_TOKEN) die('No key to save: run this where .env.astrodock is, or run astrodock login --global.');
  const { status, json } = await client.request('GET', '/whoami');
  if (status >= 400) die(json?.error || `the key did not work (${status})`);
  if (json.kind !== 'key') die('That is a person\'s session, not an access key. Use astrodock login --global.');
  let existing = null;
  try { existing = readGlobalCredentials(); } catch { existing = null; }
  const file = writeGlobalCredentials({
    baseUrl: creds.ASTRODOCK_URL.replace(/\/$/, ''),
    token: creds.ASTRODOCK_TOKEN,
    tokenName: json.name,
    owner: json.authorizedBy || null,
    apps: json.apps,
    scopes: json.scopes,
    createdAt: new Date().toISOString(),
    expiresAt: json.expiresAt || null,
    manageUrl: `${creds.ASTRODOCK_URL.replace(/\/$/, '')}/tokens`
  });
  console.log(`${existing ? 'Replaced' : 'Saved'} the shared agent key: ${file}`);
  console.log(`Key "${json.name}", ${Array.isArray(json.apps) ? `apps: ${json.apps.join(', ')}` : 'every app'}, expires ${json.expiresAt ? String(json.expiresAt).slice(0, 10) : 'never'}.`);
}

// A shared key close to expiry is the next thing that will stop an agent, and
// renewing it needs a person. Said on every command, on stderr, in the last two
// weeks.
function warnIfExpiring() {
  let creds;
  try { creds = loadCredentials(); } catch { return; }
  if (!creds.expiresAt || creds.source !== globalCredFile()) return;
  const days = Math.floor((new Date(creds.expiresAt).getTime() - Date.now()) / 86400000);
  if (days <= 14) {
    console.error(`note: the shared agent key ${days < 0 ? 'has expired' : `expires in ${days} day${days === 1 ? '' : 's'}`}. `
      + 'Renew it with: astrodock login --global');
  }
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { flags, positional } = parseFlags(rest);

  // There was no version flag at all: `astrodock --version` fell through to the
  // client and failed with "ASTRODOCK_URL is not set", which tells you nothing
  // about anything you asked.
  // `--version` arrives as the COMMAND, not as a flag — parseFlags only sees what
  // follows the command — so both shapes have to be checked.
  if (command === 'version' || command === '--version' || command === '-v'
      || flags.version || flags.v) {
    console.log(require('../package.json').version);
    return;
  }

  // Same shape as --version: `--help` is the command, not a flag. Before this it
  // fell through to the client and answered "ASTRODOCK_URL is not set" — which is
  // the first thing most people type, answered with the least useful thing.
  if (!command || command === 'help' || command === '--help' || command === '-h' || flags.help || flags.h) {
    console.log(USAGE);
    return;
  }

  // Before the client: login is how you get the credentials the client needs.
  if (command === 'login') {
    try { await cmdLogin(flags); return; }
    catch (e) { die(e.message); }
  }

  // Artifacts make their own client, after `artifacts login` has had the chance
  // to create the credentials.
  if (command === 'artifacts') {
    try { await cmdArtifacts(makeClient, positional, flags); return; }
    catch (e) { die(e.message); }
  }

  let client;
  try { client = makeClient(); }
  catch (e) { die(e.message); }
  warnIfExpiring();
  // Before anything that acts on an instance, say which one.
  if (['whoami', 'apply', 'deploy', 'deploy:watch', 'restart'].includes(command)) {
    await require('./instance').printInstance(client.base);
  }

  try {
    switch (command) {
      case 'apply': return await cmdApply(client, flags);
      case 'deploy': { await cmdDeploy(client, positional, flags); return; }
      case 'deploy:watch': return await cmdDeployWatch(client, positional, flags);
      case 'status': return await cmdStatus(client, positional, flags);
      case 'restart': return await cmdRestart(client, positional, flags);
      case 'logs': return await cmdLogs(client, positional, flags);
      case 'set-secret': return await cmdSetSecret(client, positional);
      case 'apps': return await cmdApps(client);
      case 'whoami': return await cmdWhoami(client);
      case 'users': return await cmdUsers(client, positional, flags);
      case 'domains': return await cmdDomains(client, positional, flags);
      case 'credentials:global': return await cmdCredentialsGlobal(client);
      case 'pages': return await cmdPages(client, positional, flags);
      case 'feedback': return await cmdFeedback(client, positional, flags);
      case 'work': return await cmdWork(client, positional, flags);
      case 'server': return await cmdServer(client, positional, die);
      default: die(`unknown command "${command}" (try: astrodock help)`);
    }
  } catch (e) {
    if (e.exitCode === PENDING_EXIT) process.exit(PENDING_EXIT);
    die(e.message);
  }
}

module.exports = { main, parseFlags, readManifest };
