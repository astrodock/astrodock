// Restart loads the variables saved now, and the platform can say which ones a
// running app does not have yet. No database: rows are passed in, and stand-ins
// for pm2 and docker record what they were asked to do.
// Run: node test/restart.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const CP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(CP, 'server.js'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astrodock-restart-'));
const bin = path.join(tmp, 'bin');
const calls = path.join(tmp, 'calls');
fs.mkdirSync(bin);
fs.writeFileSync(calls, '');
Object.assign(process.env, {
  PM2_HOME: tmp, ASTRODOCK_APP_CONFIG_DIR: path.join(tmp, 'config'), ASTRODOCK_APPS_DIR: path.join(tmp, 'apps'),
  ASTRODOCK_BASE_DOMAIN: 'example.test', ASTRODOCK_DOCKER_NETWORK: 'net', ASTRODOCK_PLATFORM_ONLY: 'secret-of-the-platform',
  PATH: `${bin}:${process.env.PATH}`, CALLS: calls
});
// FAIL names a call that goes wrong, once.
const shim = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\nif [ -f "$CALLS.fail" ] && echo "${name} $*" | grep -q "$(cat "$CALLS.fail")"; then rm "$CALLS.fail"; echo broken >&2; exit 1; fi\n${body}\n`, { mode: 0o755 });
shim('pm2', 'exit 0');
shim('docker', 'case "$*" in *".Config.Image"*) echo "sha256:abc|app-box:v1";; "image inspect"*) echo "sha256:abc";; esac');
const said = () => { const t = fs.readFileSync(calls, 'utf8').trim(); fs.writeFileSync(calls, ''); return t ? t.split('\n') : []; };
const breakOn = (pattern) => fs.writeFileSync(`${calls}.fail`, pattern);

const start = require(CP + '/src/runner/app-start.js');
const { computeEnv } = require(CP + '/src/lib/env-compute.js');
const { appConfigFile } = require(CP + '/src/runner/app-user.js');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); failed++; }
}

const v = (key, value, o = {}) => ({ key, value, kind: 'declared', isRequired: false, ...o });
const app = (o = {}) => ({ slug: 'notes', name: 'Notes', subdomain: 'notes', port: 4100, runtimeType: 'node', nodeIsolation: 'pm2', databaseMode: 'none', storageMode: 'none', authMode: 'public', ...o });
const pm2File = () => JSON.parse(fs.readFileSync(appConfigFile('notes', 'pm2.json'), 'utf8')).apps[0];
// What a deploy leaves behind.
function deployed(a, vars, o = {}) {
  const env = computeEnv(a, vars);
  if (a.runtimeType === 'docker' || a.nodeIsolation === 'container') {
    fs.mkdirSync(path.dirname(start.envFileFor(a)), { recursive: true });
    start.writeEnvFile(start.envFileFor(a), env);
  } else start.writePm2File(appConfigFile(a.slug, 'pm2.json'), { name: a.slug, script: 'server.js', cwd: '/data/apps/notes', uid: 'tsapp_notes', env: start.pm2Env(env) });
  start.recordBuild(a, env, o);
}

console.log('what has changed');
const base = [v('GREETING', 'hello'), v('VITE_TITLE', 'Notes')];
await test('nothing, right after a deploy', () => { deployed(app(), base); assert.deepStrictEqual(start.pendingEnv(app(), base), { restart: [], rebuild: [] }); });
await test('a new, changed, or removed variable needs a restart', () => {
  assert.deepStrictEqual(start.pendingEnv(app(), [v('GREETING', 'hi'), base[1], v('API_KEY', 'k')]).restart, ['API_KEY', 'GREETING']);
  assert.deepStrictEqual(start.pendingEnv(app(), [base[1]]).restart, ['GREETING']);
});
await test('a declared variable with no value yet is not a change', () => assert.deepStrictEqual(start.pendingEnv(app(), [...base, v('LATER', null)]).restart, []));
await test('one compiled into the page needs a deploy, not a restart', () => assert.deepStrictEqual(start.pendingEnv(app(), [base[0], v('VITE_TITLE', 'New')]), { restart: [], rebuild: ['VITE_TITLE'] }));
await test('a platform value that changed counts; one Astrodock started sending does not', () => {
  assert.deepStrictEqual(start.pendingEnv(app({ subdomain: 'jot' }), base).restart, ['ASTRODOCK_APP_URL']);
  const cfg = pm2File(); delete cfg.env.ASTRODOCK_ENV; start.writePm2File(appConfigFile('notes', 'pm2.json'), cfg);
  assert.deepStrictEqual(start.pendingEnv(app(), base).restart, []);
});
await test('with no server, everything is compiled in', () => {
  const a = app({ slug: 'page' }); start.recordBuild(a, computeEnv(a, base), { hasServer: false });
  assert.deepStrictEqual(start.pendingEnv(a, [v('GREETING', 'hi'), base[1]]), { restart: [], rebuild: ['GREETING'] });
});
await test('an app never deployed has nothing to report', () => assert.deepStrictEqual(start.pendingEnv(app({ slug: 'new' }), base), { restart: [], rebuild: [] }));

console.log('\nrestart, under PM2');
await test('starts the app with the new values, as the same user, from the same place', async () => {
  deployed(app(), base); said();
  const r = await start.restartApp(app(), [v('GREETING', 'hi'), base[1]]);
  assert.deepStrictEqual(r, { reloaded: true, loaded: ['GREETING'], rebuild: [] });
  const cfg = pm2File();
  assert.deepStrictEqual([cfg.env.GREETING, cfg.uid, cfg.cwd], ['hi', 'tsapp_notes', '/data/apps/notes']);
  assert.strictEqual(fs.statSync(appConfigFile('notes', 'pm2.json')).mode & 0o777, 0o600);
  assert.deepStrictEqual(said().map((l) => l.split(' ')[1]), ['delete', 'start', 'save']);
  assert.deepStrictEqual(start.pendingEnv(app(), [v('GREETING', 'hi'), base[1]]), { restart: [], rebuild: [] });
});
await test('the platform\'s own variables stay out of the app', () => assert.strictEqual(pm2File().env.ASTRODOCK_PLATFORM_ONLY, ''));
await test('a compiled-in change is still pending after a restart', async () => {
  fs.rmSync(appConfigFile('notes', 'built.json')); // deployed before builds were recorded
  start.writePm2File(appConfigFile('notes', 'pm2.json'), { ...pm2File(), env: computeEnv(app(), base) });
  const now = [base[0], v('VITE_TITLE', 'New')];
  assert.deepStrictEqual((await start.restartApp(app(), now)).rebuild, ['VITE_TITLE']);
  assert.deepStrictEqual(start.pendingEnv(app(), now).rebuild, ['VITE_TITLE']);
});
await test('refused, and the app left alone, when a required variable has no value', async () => {
  said(); const before = pm2File();
  await assert.rejects(start.restartApp(app(), [v('DB_KEY', null, { isRequired: true })]), (e) => e.status === 422 && e.missing[0].key === 'DB_KEY' && /DB_KEY needs a value/.test(e.message));
  assert.deepStrictEqual([said(), pm2File()], [[], before]);
});
await test('a start that fails puts the old values back and starts those', async () => {
  deployed(app(), base); said(); breakOn('pm2 start');
  await assert.rejects(start.restartApp(app(), [v('GREETING', 'bad')]));
  assert.strictEqual(pm2File().env.GREETING, 'hello');
  assert.strictEqual(said().filter((l) => l.startsWith('pm2 start')).length, 2);
});
await test('an app with no record of its variables is restarted as it was, and says so', async () => {
  said(); const r = await start.restartApp(app({ slug: 'older' }), base);
  assert.strictEqual(r.reloaded, false); assert.deepStrictEqual(said(), ['pm2 restart older']);
});

console.log('\nrestart, in a container');
for (const box of [app({ slug: 'box', runtimeType: 'docker' }), app({ slug: 'box', nodeIsolation: 'container' })]) {
  const kind = box.runtimeType === 'docker' ? 'Dockerfile' : 'Node';
  await test(`${kind}: a new container from the same image, with the new values`, async () => {
    deployed(box, [v('GREETING', 'hello')]); said();
    const r = await start.restartApp(box, [v('GREETING', 'hi')]);
    assert.deepStrictEqual(r.loaded, ['GREETING']);
    assert.match(fs.readFileSync(start.envFileFor(box), 'utf8'), /^GREETING=hi$/m);
    const did = said(); const run = did.find((l) => l.startsWith('docker run'));
    assert.match(run, /--name app-box .*--env-file \S+ app-box:v1$/);
    assert.ok(did.indexOf('docker rename app-box app-box-old') < did.indexOf(run) && did.indexOf(run) < did.lastIndexOf('docker rm -f app-box-old'));
  });
  await test(`${kind}: one that will not start is put back as it was`, async () => {
    deployed(box, [v('GREETING', 'hello')]); said(); breakOn('docker run');
    await assert.rejects(start.restartApp(box, [v('GREETING', 'bad')]));
    assert.match(fs.readFileSync(start.envFileFor(box), 'utf8'), /^GREETING=hello$/m);
    assert.deepStrictEqual(said().slice(-2), ['docker rename app-box-old app-box', 'docker start app-box']);
  });
}
await test('a line break in a value is not a change', () => {
  const box = app({ slug: 'box', runtimeType: 'docker' }); const vars = [v('PEM', 'a\nb')];
  deployed(box, vars); assert.deepStrictEqual(start.pendingEnv(box, vars).restart, []);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
