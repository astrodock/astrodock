// Scope expansion, delegation and role mapping. Run: node test/scopes.mjs
//
// Delegation is where an authorization mistake becomes privilege escalation, so
// the refusals matter more than the acceptances here.
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const S = require('../src/lib/scopes.js');
const R = require('../src/lib/roles.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); failed++; }
}
const throws = (fn, re) => assert.throws(fn, (e) => re.test(e.message), `expected /${re.source}/`);

console.log('scope expansion');

test('legacy deploy expands to the deployer preset', () => {
  const e = S.expand(['deploy']);
  assert.ok(e.includes('deploys:write'));
  assert.ok(e.includes('env:write'));
  // The two things `deploy` could technically reach but nobody meant by it.
  assert.ok(!e.includes('apps:delete'), 'legacy deploy must not carry apps:delete forward');
  assert.ok(!e.includes('exec'), 'legacy deploy must not carry exec forward');
});

test('legacy pages maps to the pages scopes', () => {
  assert.deepStrictEqual(S.expand(['pages']).sort(), ['pages:read', 'pages:write']);
});

test('unknown scopes are rejected, not silently dropped', () => {
  throws(() => S.validate(['apps:read', 'nonsense']), /Unknown scope/);
  throws(() => S.validate([]), /At least one scope/);
});

test('no preset contains exec, tokens:write or apps:delete', () => {
  for (const [name, p] of Object.entries(S.PRESETS)) {
    for (const dangerous of ['exec', 'tokens:write']) {
      assert.ok(!p.scopes.includes(dangerous), `${name} must not include ${dangerous}`);
    }
  }
  assert.ok(!S.PRESETS.deployer.scopes.includes('apps:delete'));
});

console.log('\ndelegation');

const minter = (scopes, extra = {}) => ({ scopes, appScope: [], ...extra });

test('a key cannot grant what it does not hold', () => {
  throws(
    () => S.checkDelegation(minter(['tokens:write', 'apps:read', 'deploys:write']),
      { scopes: ['apps:read', 'settings:write'] }),
    /does not hold: settings:write/
  );
});

test('a key can never grant tokens:write — chains stop at depth one', () => {
  throws(
    () => S.checkDelegation(minter(['tokens:write', 'apps:read', 'apps:write']),
      { scopes: ['tokens:write', 'apps:read'] }),
    /cannot grant tokens:write/
  );
});

test('minting requires tokens:write', () => {
  throws(() => S.checkDelegation(minter(['apps:read']), { scopes: ['apps:read'] }), /cannot create other keys/);
});

test('a key cannot mint a copy of itself', () => {
  // Lateral, not delegated — the whole point of "strictly less".
  throws(
    () => S.checkDelegation(minter(['tokens:write', 'apps:read', 'deploys:write']),
      { scopes: ['apps:read', 'deploys:write'] }),
    /strictly less/
  );
});

test('a proper subset is allowed', () => {
  assert.doesNotThrow(() => S.checkDelegation(
    minter(['tokens:write', 'apps:read', 'apps:write', 'deploys:write', 'env:write']),
    { scopes: ['apps:read', 'deploys:write'] }
  ));
});

test('app scope cannot widen', () => {
  const m = minter(['tokens:write', 'apps:read', 'deploys:write'], { appScope: ['invoices'] });
  throws(() => S.checkDelegation(m, { scopes: ['apps:read'], appScope: ['invoices', 'crm'] }), /Outside this key/);
  throws(() => S.checkDelegation(m, { scopes: ['apps:read'], appScope: [] }), /limited to specific apps/);
  assert.doesNotThrow(() => S.checkDelegation(m, { scopes: ['apps:read'], appScope: ['invoices'] }));
});

test('a minted key cannot outlive its minter', () => {
  const soon = new Date(Date.now() + 3600e3);
  const later = new Date(Date.now() + 7200e3);
  const m = minter(['tokens:write', 'apps:read', 'deploys:write'], { expiresAt: soon });
  throws(() => S.checkDelegation(m, { scopes: ['apps:read'], expiresAt: later }), /cannot outlive/);
  throws(() => S.checkDelegation(m, { scopes: ['apps:read'] }), /cannot outlive/);
  assert.doesNotThrow(() => S.checkDelegation(m, { scopes: ['apps:read'], expiresAt: soon }));
});

test('a human is not bound by delegation limits', () => {
  assert.doesNotThrow(() => S.checkDelegation(null, { scopes: S.ALL }));
});

console.log('\noperator roles');

test('roles express the same vocabulary as keys', () => {
  for (const role of Object.keys(R.ROLES)) {
    for (const s of R.scopesFor(role)) {
      assert.ok(S.SCOPES[s], `${role} grants unknown scope ${s}`);
    }
  }
});

test('viewer is read-only and includes the audit trail', () => {
  const v = R.scopesFor('viewer');
  assert.ok(v.includes('events:read'), 'viewer sees the audit trail');
  assert.ok(!v.some((s) => s.endsWith(':write')), 'viewer writes nothing');
  assert.ok(!v.includes('exec'));
});

test('operator cannot manage users, keys or the platform', () => {
  const o = R.scopesFor('operator');
  ['users:write', 'tokens:write', 'platform:write', 'apps:delete', 'exec'].forEach((s) =>
    assert.ok(!o.includes(s), `operator must not hold ${s}`));
  assert.ok(o.includes('deploys:write'));
});

test('only an owner may change an owner', () => {
  assert.strictEqual(R.canManageUser({ role: 'admin' }, { operatorRole: 'owner' }).ok, false);
  assert.strictEqual(R.canManageUser({ role: 'owner' }, { operatorRole: 'owner' }).ok, true);
});

test('keys manage end users only, and never their own principal', () => {
  const auth = { authorizedByUserId: 'u1' };
  assert.strictEqual(R.keyCanManageUser(auth, { id: 'u2', operatorRole: 'admin' }).ok, false);
  assert.strictEqual(R.keyCanManageUser(auth, { id: 'u1', operatorRole: null }).ok, false, 'own principal');
  assert.strictEqual(R.keyCanManageUser(auth, { id: 'u2', operatorRole: null }).ok, true);
});

test('a key giving an operator or its own principal an app goes through a person', () => {
  const auth = { authorizedByUserId: 'u1' };
  assert.strictEqual(R.keyGrantNeedsPerson(auth, { id: 'u2', operatorRole: 'owner' }), true);
  assert.strictEqual(R.keyGrantNeedsPerson(auth, { id: 'u1', operatorRole: 'owner' }), true, 'own principal');
  assert.strictEqual(R.keyGrantNeedsPerson(auth, { id: 'u2', operatorRole: null }), false, 'end user: normal rules');
});


console.log('\nread scopes must not grant writes');

// A router-level requireScope('x:read') covers reads AND writes unless each
// mutating route adds its own guard. admin-pages did not, so a key holding only
// pages:read could create, modify, DELETE and re-address pages and their files —
// while the preset carrying it is described as "see everything, change nothing".
// This walks the route files and insists that mutating verbs name a write guard.
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dir = new URL('../src/routes/', import.meta.url);
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('admin-') && f.endsWith('.js'));

  const offenders = [];
  for (const name of files) {
    const src = fs.readFileSync(new URL(name, dir), 'utf8');
    // Routers gated on requireAdmin are operator-only; scoped keys never reach them.
    if (/router\.use\(requireAdmin\)/.test(src)) continue;

    const routerScope = /router\.use\(requireScope\('([a-z]+):read'\)\)/.exec(src);
    if (!routerScope) continue;

    for (const line of src.split('\n')) {
      const m = /^router\.(post|put|patch|delete)\('([^']*)'\s*,\s*([^)]*)/.exec(line);
      if (!m) continue;
      const [, verb, route, rest] = m;
      const guarded = /requireScope|requirePermission|canWrite|requireRecentAuth|requireFreshAuth/.test(rest);
      if (!guarded) offenders.push(`${name}: ${verb.toUpperCase()} ${route}`);
    }
  }
  test('every mutating route under a read-scoped router names a write guard', () => {
    assert.deepStrictEqual(offenders, [],
      'these mutating routes are covered only by a :read scope');
  });
}

console.log('\nthe server terminal is the owner\'s');

test('only the owner role holds server:exec', () => {
  assert.ok(R.scopesFor('owner').includes('server:exec'));
  for (const role of ['admin', 'operator', 'viewer']) assert.ok(!R.scopesFor(role).includes('server:exec'), role);
});

test('no preset and no legacy scope expands to server:exec', () => {
  for (const [k, p] of Object.entries(S.PRESETS)) assert.ok(!p.scopes.includes('server:exec'), k);
  assert.ok(!S.expand(['*']).includes('server:exec'));
});

test('only the owner role can download or restore backups', () => {
  assert.ok(R.scopesFor('owner').includes('backups:restore'));
  for (const role of ['admin', 'operator', 'viewer']) assert.ok(!R.scopesFor(role).includes('backups:restore'), role);
  for (const [k, p] of Object.entries(S.PRESETS)) assert.ok(!p.scopes.includes('backups:restore'), k);
  assert.ok(!S.expand(['*']).includes('backups:restore'));
});

test('a key can never pass server:exec on', () => {
  const minter = { scopes: ['server:exec', 'tokens:write', 'apps:read'], appScope: [], expiresAt: null };
  assert.throws(() => S.checkDelegation(minter, { scopes: ['server:exec'], appScope: [], expiresAt: null }), /server:exec/);
});

console.log('\nperson-only routers are held to the role');

test('an operator cannot run, download or restore backups', () => {
  assert.ok(!R.scopesFor('operator').includes('backups:write'));
  assert.ok(R.scopesFor('admin').includes('backups:write'));
});

test('a viewer reads settings and changes nothing', () => {
  const v = R.scopesFor('viewer');
  assert.ok(v.includes('settings:read'));
  for (const s of ['settings:write', 'backups:write', 'platform:write', 'pages:write']) assert.ok(!v.includes(s), s);
});

// requireAdmin only says "a person, not a key". It used to be the whole check, so
// a viewer could change settings, restore a backup or rewrite the launcher. Every
// requireAdmin router except a person's own account must also name a permission.
{
  const fs = await import('node:fs');
  const dir = new URL('../src/routes/', import.meta.url);
  const offenders = [];
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    // A person's own account, and the proof options for their own factors.
    if (name === 'admin-account.js' || name === 'admin-proof.js') continue;
    const src = fs.readFileSync(new URL(name, dir), 'utf8');
    const routerLevel = /router\.use\(requireAdmin\)/.test(src);
    const routerPermit = /router\.use\([^\n]*permit\(/.test(src);
    for (const line of src.split('\n')) {
      const m = /^router\.(get|post|put|patch|delete)\('([^']*)'\s*,\s*([^)]*)/.exec(line);
      if (!m) continue;
      const [, verb, route, rest] = m;
      const gated = routerLevel || /requireAdmin/.test(rest);
      if (gated && !routerPermit && !/permit\(|canWrite/.test(rest)) offenders.push(`${name}: ${verb.toUpperCase()} ${route}`);
    }
  }
  test('every requireAdmin route also names a permission', () => {
    assert.deepStrictEqual(offenders, [], 'these routes check only that the caller is a person');
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
