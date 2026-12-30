// The check that decides whether a deploy worked.
//
// It exists because a deploy could copy new code, watch the new process die on
// EADDRINUSE, get a cheerful 200 from a stale instance still holding the port,
// and report success. That happened six times in a row before anyone noticed the
// running code was weeks old.
//
// Then the check itself inverted. `appStatus(app.slug)` was passed a string where
// an app object was expected; appStatus reads `app.runtimeType` to choose between
// pm2 and docker, so the string fell through to the pm2 path and looked up a
// process named `undefined`. Not finding one, it returned the not-found default
// of `stopped` with 0 restarts, and every Node deploy ended in "app process is
// stopped after deploy" while the app ran perfectly. Eight in a row, across two
// apps, before anyone read the log closely.
//
// Both failures are invisible in isolation: the deploy log is the only witness
// and it reads plausibly either way. So the shape is asserted here instead.
//
// Run: node test/deploy-verify.test.mjs

import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const src = fs.readFileSync(new URL('../src/runner/deploy-worker.js', import.meta.url), 'utf8');
const pc = fs.readFileSync(new URL('../src/runner/process-control.js', import.meta.url), 'utf8');

let passed = 0, failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); failed++; }
};

console.log('deploy verification');

await test('appStatus is never handed a slug', () => {
  // The whole bug, in one assertion. appStatus(app) reads app.runtimeType.
  const calls = [...src.matchAll(/appStatus\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.ok(calls.length > 0, 'expected deploy-worker to ask the supervisor something');
  for (const arg of calls) {
    assert.ok(!/\.slug\b/.test(arg),
      `appStatus(${arg}) passes a slug; it needs the app object to tell pm2 from docker`);
  }
});

await test('appStatus really does depend on the app object', () => {
  // If this ever stops being true the assertion above is worthless, so it is
  // checked rather than assumed.
  assert.match(pc, /function appStatus\(app, procs\)/);
  // Through lib/isolation, which reads both the runtime type and where the last
  // deploy put a Node app.
  assert.match(pc, /inContainer\(app\)/);
  const iso = fs.readFileSync(new URL('../src/lib/isolation.js', import.meta.url), 'utf8');
  assert.match(iso, /app\.runtimeType === 'docker'/);
  assert.match(iso, /app\.nodeIsolation === 'container'/);
});

await test('a process not found reports stopped, which is why a slug was silent', () => {
  // The reason the mistake produced a plausible message instead of a crash.
  assert.match(pc, /if \(!p\) return \{ status: 'stopped'/);
});

await test('the status is allowed to settle rather than read once', () => {
  assert.match(src, /async function settledStatus\(app\)/);
  assert.match(src, /await settledStatus\(app\)/);
  const fn = /async function settledStatus\(app\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(fn, 'could not find settledStatus');
  assert.match(fn[0], /SETTLE_ATTEMPTS/, 'it must retry');
  assert.match(fn[0], /setTimeout/, 'it must wait between reads');
});

await test('online has to hold twice, because a crash loop passes through online', () => {
  const fn = /async function settledStatus\(app\) \{[\s\S]*?\n\}/.exec(src)[0];
  assert.match(fn, /onlineRuns/);
  assert.match(fn, />= 2/, 'one online reading is a process on its way back down');
});

await test('an app out of restarts is not waited on for the full window', () => {
  const fn = /async function settledStatus\(app\) \{[\s\S]*?\n\}/.exec(src)[0];
  assert.match(fn, /'errored'/);
  assert.match(fn, /restarts \|\| 0\) > 3/);
});

await test('anything other than online fails the deploy', () => {
  // Previously only errored and stopped failed, so `launching` forever, or an
  // unknown status, would have been reported as a success.
  assert.match(src, /if \(state !== 'online'\)/);
});

await test('the stale-instance line is only claimed when something answered', () => {
  // It used to append an empty log line when the probe had failed, which is how
  // a deploy log grows blank rows nobody can explain.
  assert.match(src, /if \(healthy\) \{\s*\n\s*await appendLog\('Something is still answering/);
});

// What the check decides, run for real with stand-ins for the probe and the
// supervisor. A static site (docs.astrodock.ai) was published correctly and
// recorded as failed, because it was asked for a process it never has.
const { verifyDeploy } = createRequire(import.meta.url)('../src/runner/deploy-worker.js');
async function verify(app, built, { answers = false, status = 'stopped' } = {}) {
  const log = [], asked = [];
  const checks = {
    probe: async () => { asked.push('probe'); return answers; },
    settledStatus: async () => { asked.push('status'); return { status, restarts: 0, pid: 7 }; }
  };
  let error = null;
  try { await verifyDeploy(app, built, async (l) => { log.push(l); }, checks); } catch (e) { error = e.message; }
  return { log: log.join('\n'), asked, error };
}
const node = { slug: 'a', runtimeType: 'node' };

await test('an app with no server succeeds once its files are published', async () => {
  const r = await verify(node, { hasServer: false, published: true });
  assert.equal(r.error, null);
  assert.deepEqual(r.asked, [], 'there is no process to ask about');
  assert.match(r.log, /no server/);
});

await test('an app with no server and nothing built fails', async () => {
  const r = await verify(node, { hasServer: false, published: false });
  assert.match(r.error, /nothing was deployed/);
});

await test('an app with a server still fails when its process is stopped', async () => {
  for (const published of [true, false]) {
    const r = await verify(node, { hasServer: true, published }, { answers: true });
    assert.match(r.error, /process is stopped after deploy/);
    assert.match(r.log, /older instance is holding the port/);
  }
});

await test('an app with a server succeeds when its process is online', async () => {
  const r = await verify(node, { hasServer: true, published: false }, { answers: true, status: 'online' });
  assert.equal(r.error, null);
  assert.deepEqual(r.asked, ['probe', 'status']);
});

await test('a Dockerfile app is probed and not failed on process status', async () => {
  const r = await verify({ slug: 'a', runtimeType: 'docker' }, { hasServer: true, published: false });
  assert.equal(r.error, null);
  assert.deepEqual(r.asked, ['probe']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
