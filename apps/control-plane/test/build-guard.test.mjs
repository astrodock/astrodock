// A build must never take the server down: the room check, the caps, and what
// happens to a build that passes them. The parts that measure processes need
// Linux; elsewhere they are skipped and say so.
// Run: node test/build-guard.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const CP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(CP, 'server.js'));
process.env.ASTRODOCK_BASE_DOMAIN ||= 'example.test';
const guard = require(CP + '/src/runner/build-guard.js');

let passed = 0, failed = 0, skipped = 0;
async function test(name, fn, { linux = false } = {}) {
  if (linux && process.platform !== 'linux') { console.log(`  skip ${name} (needs Linux)`); skipped++; return; }
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); failed++; }
}
const run = (command, o = {}) => guard.runGuarded(command, { cwd: '/', env: process.env, capMb: 400, timeoutMs: 20000, label: 'The build', ...o });
const node = (js) => `"${process.execPath}" -e '${js}'`;
const running = (mark) => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid).some((p) => {
  try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(mark) && !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${p}/status`, 'utf8')); } catch { return false; }
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('build guard');
await test('reads the server\'s memory and swap', () => {
  assert.deepStrictEqual(guard.readMemory('MemTotal: 2014000 kB\nMemAvailable:   808960 kB\nSwapFree:       4194300 kB\n'), { availableMb: 790, swapFreeMb: 4095 });
  assert.deepStrictEqual(guard.readMemory('MemAvailable: 1024 kB\n'), { availableMb: 1, swapFreeMb: 0 });
});
await test('refuses to start with no room, and says what to do', () => {
  assert.throws(() => guard.plan({}, { availableMb: 500, swapFreeMb: 0 }), /Not enough memory.*500 MB of memory and no swap.*Nothing was changed/s);
});
await test('a tight server gets a smaller cap, never more than is free', () => {
  assert.strictEqual(guard.plan({}, { availableMb: 790, swapFreeMb: 0 }).capMb, Math.min(guard.buildCapMb({}), 790 - guard.RESERVE_MB));
  assert.strictEqual(guard.plan({}, { availableMb: 60000, swapFreeMb: 0 }).capMb, guard.buildCapMb({}));
});
await test('returns what a command printed', async () => assert.strictEqual(await run('echo hello; echo there 1>&2'), 'hello\nthere'));
await test('a failing command fails, with its output', async () => {
  await assert.rejects(run('echo why; exit 3'), (e) => /failed \(exit 3\)/.test(e.message) && e.stdout === 'why');
});
await test('a build over its cap is stopped, with everything it started', async () => {
  const eat = 'const a=[];setInterval(()=>a.push(Buffer.alloc(40e6,1)),60)//eats-memory';
  await assert.rejects(run(`(${node(eat)}) & wait`), /over its limit of 400 MB/);
  await pause(300);
  assert.ok(!running('eats-memory'), 'the build is still running');
}, { linux: true });
await test('memory is added up across a build\'s processes', async () => {
  const some = 'const b=Buffer.alloc(180e6,1);setTimeout(()=>{},15000)//holds-some';
  await assert.rejects(run(`${node(some)} & ${node(some)} & ${node(some)} & wait`), /over its limit/);
}, { linux: true });
await test('the time limit stops the build itself, not only its shell', async () => {
  // In a session of its own, which killing the group alone would miss.
  await assert.rejects(run('setsid sleep 987 & sleep 986; echo done', { timeoutMs: 1500 }), /stopped after 2 seconds/);
  await pause(300);
  assert.ok(!running('987') && !running('986'), 'it outlived its time limit');
}, { linux: true });
await test('the kernel is told to pick the build first', async () => assert.strictEqual(await run('cat /proc/self/oom_score_adj'), '1000'), { linux: true });
await test('something left in the background does not hang the deploy', async () => {
  const at = Date.now();
  assert.strictEqual(await run('sleep 15 & echo done'), 'done');
  assert.ok(Date.now() - at < 6000);
});

const worker = fs.readFileSync(CP + '/src/runner/deploy-worker.js', 'utf8');
await test('the room check comes before the old source is removed', () => assert.ok(worker.indexOf('guard.plan(app)') > 0 && worker.indexOf('guard.plan(app)') < worker.indexOf('fs.rmSync(repoDir')));
await test('every command an app supplies goes through the guard', () => {
  assert.ok(!/execFileSync\('sh'/.test(worker));
  for (const m of worker.matchAll(/(await )?runAsApp\((appSrc|apiPath)/g)) assert.ok(m[1], 'a guarded command is not awaited');
});

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(failed ? 1 : 0);
