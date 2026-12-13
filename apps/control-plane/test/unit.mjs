// Pure-logic unit tests: env computation + Caddyfile generation.
// Run: node test/unit.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// A base domain is no longer defaulted — empty means "first-run setup pending", and
// the Caddy generator then emits the wizard site instead of hostname-keyed blocks.
// Set one before loading config so these tests exercise the CONFIGURED path; the
// unconfigured path gets its own tests at the bottom.
process.env.ASTRODOCK_BASE_DOMAIN = 'localhost';

const { computeEnv, computeMissingRequired } = require('../src/lib/env-compute.js');
const { generateCaddyfile, parseRedirects } = require('../src/provision/caddy.js');
const config = require('../src/config.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); failed++; }
}

const internalApp = {
  slug: 'notes', name: 'Notes', subdomain: 'notes', port: 3101,
  runtimeType: 'node', authMode: 'platform', databaseMode: 'internal', storageMode: 'internal',
  appSecret: 'sk_abc', appJwtSecret: 'jwt_abc',
  dbName: 'app_notes', dbUser: 'app_notes', dbPassword: 'pw', storagePrefix: 'notes/'
};

console.log('env computation');

test('internal app injects DB url, storage set, auth set, PORT alias', () => {
  const env = computeEnv(internalApp, []);
  assert.ok(env.ASTRODOCK_DATABASE_URL.includes('app_notes'));
  assert.strictEqual(env.ASTRODOCK_DATABASE_ENGINE, 'postgres');
  assert.strictEqual(env.ASTRODOCK_STORAGE_PREFIX, 'notes/');
  assert.ok(env.ASTRODOCK_STORAGE_ACCESS_KEY !== undefined);
  assert.strictEqual(env.ASTRODOCK_APP_ID, 'notes');
  assert.strictEqual(env.ASTRODOCK_APP_SECRET, 'sk_abc');
  assert.strictEqual(env.PORT, env.ASTRODOCK_PORT);
  assert.strictEqual(env.ASTRODOCK_PORT, '3101');
});

test('public/none app injects no db/storage/auth vars', () => {
  const env = computeEnv({ ...internalApp, authMode: 'public', databaseMode: 'none', storageMode: 'none' }, []);
  assert.ok(!('ASTRODOCK_DATABASE_URL' in env));
  assert.ok(!('ASTRODOCK_STORAGE_ENDPOINT' in env));
  assert.ok(!('ASTRODOCK_APP_SECRET' in env));
  assert.strictEqual(env.ASTRODOCK_APP_SLUG, 'notes');
});

test('declared var uses default when unset; value when set', () => {
  const withDefault = computeEnv({ ...internalApp, databaseMode: 'none', storageMode: 'none' },
    [{ key: 'INVOICE_PREFIX', kind: 'declared', value: null, defaultValue: 'INV-', isSecret: false }]);
  assert.strictEqual(withDefault.INVOICE_PREFIX, 'INV-');
  const withValue = computeEnv({ ...internalApp, databaseMode: 'none', storageMode: 'none' },
    [{ key: 'INVOICE_PREFIX', kind: 'declared', value: 'X-', defaultValue: 'INV-', isSecret: false }]);
  assert.strictEqual(withValue.INVOICE_PREFIX, 'X-');
});

test('gate: external storage requires the 5 storage vars', () => {
  const app = { ...internalApp, databaseMode: 'none', storageMode: 'external' };
  const missing = computeMissingRequired(app, []).map((m) => m.key);
  assert.ok(missing.includes('ASTRODOCK_STORAGE_ACCESS_KEY'));
  assert.ok(missing.includes('ASTRODOCK_STORAGE_SECRET_KEY'));
  assert.strictEqual(missing.length, 5);
});

console.log('\ncaddyfile generation');

test('node app block proxies /api/* and serves static', () => {
  const cfg = generateCaddyfile([internalApp]);
  assert.ok(cfg.includes('admin 0.0.0.0:2019'), 'keeps admin API up');
  assert.ok(cfg.includes('handle /api/*'), 'node app has /api proxy');
  assert.ok(/reverse_proxy runner:3101/.test(cfg), 'proxies /api to the runner container + app port');
  assert.ok(cfg.includes('try_files {path} /index.html'), 'SPA fallback');
});

test('docker app block whole-proxies the subdomain', () => {
  const cfg = generateCaddyfile([{ ...internalApp, slug: 'pytool', subdomain: 'pytool', runtimeType: 'docker', port: 3102 }]);
  assert.ok(/reverse_proxy app-pytool:3102/.test(cfg), 'whole-proxy to sibling container');
  assert.ok(!/handle \/api\/\*[\s\S]*app-pytool/.test(cfg), 'docker app has no /api split');
});

test('a unix-socket admin address is pushed as the socket, with no :2019 listener', () => {
  const prev = config.caddyAdmin;
  config.caddyAdmin = 'unix:///run/caddy-admin/admin.sock';
  try {
    const cfg = generateCaddyfile([internalApp]);
    assert.ok(cfg.includes('\tadmin unix//run/caddy-admin/admin.sock\n'), 'admin on the socket');
    assert.ok(!cfg.includes('2019'), 'no TCP admin listener');
  } finally {
    config.caddyAdmin = prev;
  }
});

console.log('\napp file access');

test('resolveInApp refuses a symlink that leads out of the app', () => {
  const { resolveInApp } = require('../src/runner/app-ops.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adock-ops-'));
  const prev = config.paths.apps;
  config.paths.apps = tmp;
  try {
    fs.mkdirSync(path.join(tmp, 'mine'));
    fs.mkdirSync(path.join(tmp, 'other'));
    fs.writeFileSync(path.join(tmp, 'other', 'secret.txt'), 'x');
    fs.writeFileSync(path.join(tmp, 'mine', 'ok.txt'), 'y');
    fs.symlinkSync(path.join(tmp, 'other', 'secret.txt'), path.join(tmp, 'mine', 'link.txt'));
    assert.throws(() => resolveInApp('mine', 'link.txt'), /outside the app/);
    assert.throws(() => resolveInApp('mine', '../other/secret.txt'), /outside the app/);
    assert.ok(resolveInApp('mine', 'ok.txt').target.endsWith(path.join('mine', 'ok.txt')));
    assert.ok(resolveInApp('mine', 'missing.txt').target.endsWith('missing.txt'), 'missing is not an error here');
  } finally {
    config.paths.apps = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log('\napex routing');

// These assertions used to hardcode the https shape of a site address and passed
// only because the machine running them happened to have TLS on. CI runs with
// ASTRODOCK_TLS_MODE=off, where a site block is written `http://host {` and a
// redirect target is http — so the tests failed while the code was right. Derive
// the expected text the way the generator does, and check both modes on purpose.
const siteAddr = (host) => (config.tlsMode === 'off' ? `http://${host}` : host);
const hasBlock = (cfg, host) => cfg.includes(`\n${siteAddr(host)} {`);

test('no apex app: the bare base domain gets no site block', () => {
  const cfg = generateCaddyfile([internalApp]);
  assert.ok(!hasBlock(cfg, config.baseDomain),
    'nothing answers the apex unless an operator asked for it');
});

test('no apex app, a redirect named: the apex and www send people there', () => {
  const cfg = generateCaddyfile([internalApp], { apexRedirect: 'https://astrodock.ai/artifacts' });
  assert.ok(hasBlock(cfg, config.baseDomain) && hasBlock(cfg, `www.${config.baseDomain}`));
  assert.ok(cfg.includes('redir https://astrodock.ai/artifacts temporary'));
  assert.ok(!generateCaddyfile([internalApp], { apexRedirect: 'https://x.test/{env.SECRET}' }).includes('env.SECRET'), 'no placeholders');
  assert.ok(!generateCaddyfile([internalApp], { apexApp: internalApp.slug, apexRedirect: 'https://x.test/' }).includes('redir https://x.test/'), 'an apex app wins');
});

test('apex app serves the bare domain AND keeps its own subdomain', () => {
  const cfg = generateCaddyfile([internalApp], { apexApp: internalApp.slug });
  assert.ok(hasBlock(cfg, config.baseDomain), 'apex block exists');
  assert.ok(hasBlock(cfg, `${internalApp.subdomain}.${config.baseDomain}`),
    'the subdomain is not moved, it is added to');
});

test('www redirects to the apex rather than serving a second copy', () => {
  const cfg = generateCaddyfile([internalApp], { apexApp: internalApp.slug });
  const scheme = config.tlsMode === 'off' ? 'http' : 'https';
  assert.ok(hasBlock(cfg, `www.${config.baseDomain}`), 'www block exists');
  assert.ok(cfg.includes(`redir ${scheme}://${config.baseDomain}{uri} permanent`),
    'permanent redirect, path preserved');
});

test('www can be turned off without losing the apex', () => {
  const cfg = generateCaddyfile([internalApp], { apexApp: internalApp.slug, apexWww: false });
  assert.ok(!hasBlock(cfg, `www.${config.baseDomain}`), 'no www block');
  assert.ok(hasBlock(cfg, config.baseDomain), 'apex still served');
});

test('an apex pointing at an app that is not deployed routes nothing', () => {
  const cfg = generateCaddyfile([internalApp], { apexApp: 'ghost' });
  assert.ok(!hasBlock(cfg, config.baseDomain),
    'a stale slug must not produce a block pointing at nothing');
});

test('a docker app at the apex is whole-proxied, not split', () => {
  const d = { ...internalApp, slug: 'site', subdomain: 'site', runtimeType: 'docker', port: 3105 };
  const cfg = generateCaddyfile([d], { apexApp: 'site' });
  assert.ok(cfg.includes('reverse_proxy app-site:3105'), 'whole-proxy at the apex too');
});

test('the apex honours the TLS mode instead of assuming https', () => {
  const saved = config.tlsMode;
  try {
    for (const [mode, expected] of [['off', `http://${config.baseDomain} {`],
                                    ['auto', `${config.baseDomain} {`]]) {
      config.applyRuntimeDomain({ tlsMode: mode });
      const cfg = generateCaddyfile([internalApp], { apexApp: internalApp.slug });
      assert.ok(cfg.includes(expected), `tlsMode=${mode} should write "${expected.trim()}"`);
    }
  } finally {
    config.applyRuntimeDomain({ tlsMode: saved });
  }
});

console.log('\nstatic sites vs single-page apps');

test('an SPA sends unknown paths to index.html', () => {
  const cfg = generateCaddyfile([{ ...internalApp, spa: true }]);
  assert.ok(cfg.includes('try_files {path} /index.html'), 'client router owns the URL');
  assert.ok(!cfg.includes('handle_errors'), 'no error page: there is nothing missing to report');
});

test('a static site returns a real 404 instead of the homepage', () => {
  // Scoped to the app's own block: the dashboard is an SPA and legitimately has
  // the index.html fallback, so a whole-config search proves nothing.
  const cfg = generateCaddyfile([{ ...internalApp, spa: false }]);
  const block = cfg.slice(cfg.indexOf(`${internalApp.subdomain}.${config.baseDomain} {`));
  const app = block.slice(0, block.indexOf('\n}\n') + 3);
  assert.ok(!app.includes('try_files {path} /index.html'),
    'serving the homepage for a dead link hides it from visitors and crawlers');
  assert.ok(app.includes('{path}.html'), '/install should find install.html');
  assert.ok(cfg.includes('rewrite * /{err.status_code}.html'), 'serves 404.html, keeping the 404');
});

test('handle_errors sits beside handle, never inside it', () => {
  // Caddy rejects handle_errors as a nested handler; nesting it would have made
  // every site block fail to load. Cheap to assert, catastrophic to get wrong.
  const cfg = generateCaddyfile([{ ...internalApp, spa: false }]);
  const block = cfg.slice(cfg.indexOf(`${internalApp.subdomain}.`));
  const handleEnd = block.indexOf('\n\t}');
  assert.ok(block.indexOf('handle_errors') > handleEnd, 'handle_errors is outside the handle block');
});

test('spa defaults to true for an app that never declared it', () => {
  const { spa, ...noSpa } = internalApp; // eslint-disable-line no-unused-vars
  const cfg = generateCaddyfile([noSpa]);
  assert.ok(cfg.includes('try_files {path} /index.html'), 'existing apps keep the behaviour they had');
});

test('a static app at the apex gets the same treatment', () => {
  const cfg = generateCaddyfile([{ ...internalApp, spa: false }], { apexApp: internalApp.slug });
  const apexPart = cfg.slice(cfg.indexOf(`\n${config.tlsMode === 'off' ? 'http://' : ''}${config.baseDomain} {`));
  assert.ok(apexPart.includes('handle_errors'), 'the apex is not a second-class route');
});

console.log('\naddress redirects');

test('a well-formed line becomes a redirect that keeps the path', () => {
  const cfg = generateCaddyfile([internalApp], { redirects: 'get https://example.com/install.sh' });
  assert.ok(cfg.includes(`get.${config.baseDomain} {`), 'the host gets a block');
  assert.ok(cfg.includes('redir https://example.com/install.sh{uri} temporary'),
    'path and query are carried through, and it is not cached forever');
});

test('blank lines and comments are ignored, not treated as errors', () => {
  const { redirects, errors } = parseRedirects('\n# a note\n\nget https://example.com/x\n');
  assert.strictEqual(errors.length, 0);
  assert.strictEqual(redirects.length, 1);
});

test('a malformed line is reported rather than silently dropped', () => {
  assert.ok(parseRedirects('get').errors.length, 'a name with no target');
  assert.ok(parseRedirects('get example.com').errors.length, 'target needs a scheme');
  assert.ok(parseRedirects('GET https://example.com').errors.length, 'names are lowercase');
  assert.ok(parseRedirects('get https://a.com https://b.com').errors.length, 'two targets');
});

test('a redirect can never shadow an app that is already served there', () => {
  const cfg = generateCaddyfile([internalApp], {
    redirects: `${internalApp.subdomain} https://evil.example.com`
  });
  assert.ok(!cfg.includes('https://evil.example.com'), 'the app keeps its own subdomain');
  assert.ok(cfg.includes(`${internalApp.subdomain}.${config.baseDomain} {`), 'and is still served');
});

test('no redirects configured emits nothing', () => {
  const cfg = generateCaddyfile([internalApp], {});
  assert.ok(!cfg.includes('redir http'), 'nothing invented when the setting is empty');
});

console.log('\nfirst-run setup mode');

test('unconfigured: serves the wizard on :80 with auto_https off', () => {
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: '' });
    assert.strictEqual(config.isConfigured(), false);
    const cfg = generateCaddyfile([internalApp]);
    assert.ok(cfg.includes(':80 {'), 'listens on plain :80 (reachable by IP)');
    assert.ok(cfg.includes('auto_https off'), 'no cert attempt without a domain');
    assert.ok(cfg.includes('handle /setup/*'), 'setup API is reachable');
    assert.ok(cfg.includes('try_files {path} /index.html'), 'admin SPA is served');
    assert.ok(!cfg.includes('notes.'), 'no hostname-keyed app blocks before a domain exists');
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved });
  }
});

test('unconfigured: pages host does not swallow every request', () => {
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: '' });
    assert.strictEqual(config.isPagesHost('pages.'), false);
    assert.strictEqual(config.isPagesHost('anything'), false);
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved });
  }
});

test('configured admin host still routes /setup/* to the API', () => {
  // Regression: the admin block proxied /admin, /verify, /webhooks, /health and
  // /account but not /setup — so once a domain was set, GET /setup/status fell
  // through to the SPA catch-all and returned HTML. The admin UI calls it on every
  // mount, so it silently degraded instead of failing loudly. Caught end-to-end,
  // not by any unit test, which is why this one exists.
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: 'apps.example.com' });
    const cfg = generateCaddyfile([]);
    assert.ok(cfg.includes('handle /setup/*'), '/setup/* must be proxied on the admin host');
    const adminIdx = cfg.indexOf('admin.apps.example.com');
    const setupIdx = cfg.indexOf('handle /setup/*', adminIdx);
    const spaIdx = cfg.indexOf('try_files {path} /index.html', adminIdx);
    assert.ok(setupIdx > adminIdx && setupIdx < spaIdx, '/setup/* must come before the SPA catch-all');
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved });
  }
});

test('every control-plane path is proxied, in BOTH routing modes', () => {
  // This has now bitten twice: a route added to one Caddy block but not the other
  // returns index.html rather than JSON — a 200 that fails on parse, which is far
  // harder to notice than a 404. Assert the list rather than individual paths.
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: '' });
    const setupMode = generateCaddyfile([]);
    ['/setup/*', '/admin/*', '/whoami', '/health'].forEach((p) =>
      assert.ok(setupMode.includes(`handle ${p}`), `setup mode must proxy ${p}`));

    config.applyRuntimeDomain({ baseDomain: 'apps.example.com' });
    const configured = generateCaddyfile([]);
    ['/setup/*', '/admin/*', '/whoami', '/authorize', '/token', '/login*', '/launch', '/verify', '/health',
      '/mobile/*', '/.well-known/astrodock.json']
      .forEach((p) => assert.ok(configured.includes(`handle ${p}`), `configured mode must proxy ${p}`));
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved });
  }
});

test('passkeys: the hosted sign-in origin is related to the admin RP', () => {
  // App sign-in lives on auth.<domain>, passkeys are bound to admin.<domain>.
  // The browser allows it only if the admin host serves /.well-known/webauthn
  // listing the auth origin, and the server must accept assertions from it.
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: 'apps.example.com' });
    const passkeys = require('../src/lib/passkeys.js');
    assert.strictEqual(passkeys.rpId(), 'admin.apps.example.com');
    // CI runs with ASTRODOCK_TLS_MODE=off, which makes every origin http.
    const scheme = config.tlsMode === 'off' ? 'http' : 'https';
    assert.deepStrictEqual(passkeys.relatedOrigins(), [`${scheme}://auth.apps.example.com`]);
    assert.deepStrictEqual(passkeys.signInOrigins(), [`${scheme}://admin.apps.example.com`, `${scheme}://auth.apps.example.com`]);
    const cfg = generateCaddyfile([]);
    const adminIdx = cfg.indexOf('admin.apps.example.com {');
    const authIdx = cfg.indexOf('auth.apps.example.com {');
    const wk = cfg.indexOf('handle /.well-known/webauthn', adminIdx);
    const spaIdx = cfg.indexOf('try_files {path} /index.html', adminIdx);
    assert.ok(wk > adminIdx && wk < spaIdx, '/.well-known/webauthn must be proxied on the admin host, before the SPA');
    const authEnd = cfg.indexOf('}\n}', authIdx);
    assert.ok(!cfg.slice(authIdx, authEnd).includes('/.well-known/webauthn'), 'the auth host does not serve it');
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved });
  }
});

test('setting a domain at runtime re-keys routing and the pages host', () => {
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: 'apps.example.com', tlsMode: 'auto', acmeEmail: 'ops@example.com' });
    assert.strictEqual(config.pages.host, 'pages.apps.example.com');
    assert.strictEqual(config.isPagesHost('pages.apps.example.com'), true);
    const cfg = generateCaddyfile([internalApp]);
    assert.ok(cfg.includes('admin.apps.example.com'), 'admin block picks up the new domain');
    assert.ok(cfg.includes('notes.apps.example.com'), 'app block picks up the new domain');
    assert.ok(cfg.includes('email ops@example.com'), 'ACME contact flows into the global block');
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved, tlsMode: 'internal', acmeEmail: '' });
  }
});

test('CORS opens only while unconfigured, then closes to the base domain', () => {
  const saved = config.baseDomain;
  try {
    config.applyRuntimeDomain({ baseDomain: '' });
    assert.strictEqual(config.isAllowedOrigin('http://203.0.113.10'), true, 'wizard reachable by IP');
    config.applyRuntimeDomain({ baseDomain: 'apps.example.com' });
    assert.strictEqual(config.isAllowedOrigin('http://203.0.113.10'), false, 'closes once configured');
    assert.strictEqual(config.isAllowedOrigin('https://admin.apps.example.com'), true);
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved });
  }
});

test('credentialed CORS is only for the admin and auth hosts', () => {
  const saved = config.baseDomain;
  const savedTls = config.tlsMode;
  try {
    config.applyRuntimeDomain({ baseDomain: 'apps.example.com', tlsMode: 'auto' });
    assert.strictEqual(config.isCredentialedOrigin('https://admin.apps.example.com'), true);
    assert.strictEqual(config.isCredentialedOrigin('https://auth.apps.example.com'), true);
    assert.strictEqual(config.isCredentialedOrigin('https://notes.apps.example.com'), false, 'an app gets no credentials');
    assert.strictEqual(config.isCredentialedOrigin('https://pages.apps.example.com'), false, 'pages get no credentials');
    assert.strictEqual(config.isAllowedOrigin('https://notes.apps.example.com'), true, 'apps still get plain CORS');
    assert.strictEqual(config.isAllowedOrigin('http://notes.apps.example.com'), false, 'no plain http once TLS is on');
  } finally {
    config.applyRuntimeDomain({ baseDomain: saved, tlsMode: savedTls });
  }
});

console.log('\npreset setup token');

const { validatePresetToken, MIN_PRESET_TOKEN_LENGTH } = require('../src/routes/setup.js');

test('a short operator-supplied token is refused, not silently accepted', () => {
  // It would be brute-forceable over the open internet in the window before the
  // account is claimed. Falling back to a generated token is the safe failure.
  assert.strictEqual(validatePresetToken('short').ok, false);
  assert.strictEqual(validatePresetToken('a'.repeat(MIN_PRESET_TOKEN_LENGTH - 1)).ok, false);
  assert.strictEqual(validatePresetToken('a'.repeat(MIN_PRESET_TOKEN_LENGTH)).ok, true);
});

test('empty / whitespace tokens are refused', () => {
  assert.strictEqual(validatePresetToken('').ok, false);
  assert.strictEqual(validatePresetToken(null).ok, false);
  assert.strictEqual(validatePresetToken(undefined).ok, false);
  // A pasted cloud-init value can pick up stray whitespace; that would silently
  // never match what the operator thinks they typed.
  assert.strictEqual(validatePresetToken('has space in it here').ok, false);
});

test('a valid token is trimmed, not rejected, for stray edge whitespace', () => {
  const r = validatePresetToken('  my-really-long-setup-token  ');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.value, 'my-really-long-setup-token');
});

console.log('\nDNS zone matching');

const { pickZone, wildcardRecordName } = require('../src/lib/dns-providers.js');

test('picks the longest matching zone, not the first', () => {
  const zones = [{ name: 'example.com' }, { name: 'apps.example.com' }, { name: 'other.com' }];
  // A delegated subdomain zone must win, or the record lands in the parent where
  // it will never be served.
  assert.strictEqual(pickZone(zones, 'apps.example.com').name, 'apps.example.com');
  assert.strictEqual(pickZone(zones, 'deep.apps.example.com').name, 'apps.example.com');
  assert.strictEqual(pickZone([{ name: 'example.com' }], 'apps.example.com').name, 'example.com');
});

test('does not match a zone that merely shares a suffix string', () => {
  // "notexample.com".endsWith("example.com") is true — matching on raw string
  // suffix would hand someone else's zone the record.
  assert.strictEqual(pickZone([{ name: 'example.com' }], 'notexample.com'), null);
  assert.strictEqual(pickZone([{ name: 'example.com' }], 'other.com'), null);
});

test('record name is relative to the zone', () => {
  assert.strictEqual(wildcardRecordName({ name: 'example.com' }, 'apps.example.com'), '*.apps');
  assert.strictEqual(wildcardRecordName({ name: 'example.com' }, 'a.b.example.com'), '*.a.b');
  // Base domain IS the zone: a bare wildcard, not "*." with an empty label.
  assert.strictEqual(wildcardRecordName({ name: 'example.com' }, 'example.com'), '*');
});

console.log('\nTOTP (RFC 6238)');

const totp = require('../src/lib/totp.js');

test('matches the RFC 6238 test vectors', () => {
  // Appendix B, SHA-1. The RFC prints 8 digits; we emit 6, so compare the tail.
  const seed = totp.base32Encode(Buffer.from('12345678901234567890'));
  const vectors = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'],
    [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']];
  for (const [unix, expected] of vectors) {
    assert.strictEqual(totp.codeForStep(seed, Math.floor(unix / 30)), expected.slice(-6), `t=${unix}`);
  }
});

test('base32 round-trips', () => {
  const buf = Buffer.from('a slightly awkward length');
  assert.strictEqual(totp.base32Decode(totp.base32Encode(buf)).toString(), buf.toString());
});

test('a spent step cannot be reused', () => {
  const secret = totp.generateSecret();
  const step = totp.stepFor();
  const code = totp.codeForStep(secret, step);
  assert.strictEqual(totp.verify(secret, code).ok, true);
  // Same code, but the step is now recorded as spent.
  assert.strictEqual(totp.verify(secret, code, { lastStep: step }).ok, false);
});

test('accepts one step of clock drift either side, and nothing further', () => {
  const secret = totp.generateSecret();
  const now = totp.stepFor();
  assert.strictEqual(totp.verify(secret, totp.codeForStep(secret, now - 1)).ok, true);
  assert.strictEqual(totp.verify(secret, totp.codeForStep(secret, now + 1)).ok, true);
  assert.strictEqual(totp.verify(secret, totp.codeForStep(secret, now + 3)).ok, false);
});

test('malformed input is rejected before any crypto runs', () => {
  const secret = totp.generateSecret();
  ['', '12345', '1234567', 'abcdef', null].forEach((bad) =>
    assert.strictEqual(totp.verify(secret, bad).ok, false));
});

console.log('\nstructured app operations');

const ops = require('../src/runner/app-ops.js');

test('paths are contained to the app directory', () => {
  // The whole safety property: a caller names a path, so it must not be able to
  // name one outside the app — the runner's own filesystem holds the Docker socket
  // and every app's build.
  assert.doesNotThrow(() => ops.resolveInApp('notes', 'server/server.js'));
  assert.doesNotThrow(() => ops.resolveInApp('notes', '.'));
  ['../', '../../etc/passwd', 'a/../../..//etc/shadow', '/etc/passwd'].forEach((bad) =>
    assert.throws(() => ops.resolveInApp('notes', bad), /outside the app/, `should refuse ${bad}`));
});

test('a sibling app directory is not reachable by prefix', () => {
  // "notes-evil" starts with "notes"; a naive startsWith check would allow it.
  assert.throws(() => ops.resolveInApp('notes', '../notes-evil/secret'), /outside the app/);
});

test('only commands declared in app.json can be run', async () => {
  const app = { slug: 'notes', manifest: { scripts: { migrate: 'echo migrated' } } };
  assert.deepStrictEqual(ops.declaredCommands(app), ['migrate']);
  await assert.rejects(() => ops.runDeclared(app, [], 'rm -rf /'), /No such command/);
  await assert.rejects(() => ops.runDeclared({ slug: 'x', manifest: {} }, [], 'anything'), /declares no commands/);
});

test('runtime env reports whether secrets are set, never their values', () => {
  const vars = [{ key: 'OPENAI_API_KEY', kind: 'declared', value: 'sk-realvalue', isSecret: true }];
  const rows = ops.runtimeEnv({ ...internalApp, databaseMode: 'none', storageMode: 'none' }, vars);
  const secret = rows.find((r) => r.key === 'OPENAI_API_KEY');
  assert.strictEqual(secret.isSet, true, 'reports that it is set');
  assert.strictEqual(secret.value, null, 'never returns the value');
  assert.ok(secret.length > 0, 'length is useful for "did the whole thing paste"');
  const appSecret = rows.find((r) => r.key === 'ASTRODOCK_APP_SECRET');
  if (appSecret) assert.strictEqual(appSecret.value, null, 'platform secrets masked too');
});

console.log('\nport exposure');

const { parsePorts } = require('../src/runner/exposure.js');

test('0.0.0.0 and [::] bindings count as internet-facing; 127.0.0.1 does not', () => {
  const p = parsePorts('0.0.0.0:443->443/tcp, [::]:443->443/tcp, 127.0.0.1:5432->5432/tcp');
  assert.strictEqual(p.length, 3);
  assert.deepStrictEqual(p.map((x) => x.public), [true, true, false]);
  assert.strictEqual(p[2].hostPort, '5432');
});

test('container-internal ports (no ->) are not published at all', () => {
  assert.deepStrictEqual(parsePorts('8333/tcp, 9333/tcp'), []);
  assert.strictEqual(parsePorts('').length, 0);
  assert.strictEqual(parsePorts(null).length, 0);
});

test('host port is read, not the container port', () => {
  const [p] = parsePorts('0.0.0.0:15432->5432/tcp');
  assert.strictEqual(p.hostPort, '15432');
  assert.strictEqual(p.containerPort, '5432');
  assert.strictEqual(p.proto, 'tcp');
});

// ── version + update comparison ──────────────────────────────────────────────

console.log('\nversion');

const version = require('../src/lib/version.js');

test('semver comparison orders releases correctly', () => {
  assert.ok(version.compare('0.0.5', '0.0.6') < 0);
  assert.ok(version.compare('0.0.6', '0.0.6') === 0);
  assert.ok(version.compare('0.1.0', '0.0.9') > 0);
  assert.ok(version.compare('1.0.0', '0.9.9') > 0);
  // Two-digit segments must not be compared as strings: "10" > "9".
  assert.ok(version.compare('0.0.9', '0.0.10') < 0);
  assert.ok(version.compare('0.9.0', '0.10.0') < 0);
});

test('a leading v is noise, not part of the version', () => {
  assert.strictEqual(version.compare('v0.0.6', '0.0.6'), 0);
  assert.strictEqual(version.normalize('v1.2.3'), '1.2.3');
});

test('a pre-release sorts before the release it belongs to', () => {
  assert.ok(version.compare('0.1.0-rc1', '0.1.0') < 0);
  assert.ok(version.compare('0.1.0', '0.1.0-rc1') > 0);
  assert.ok(version.compare('0.1.0-rc1', '0.1.0-rc2') < 0);
});

test('only real versions are treated as comparable', () => {
  assert.ok(version.isSemver('v0.0.6'));
  assert.ok(version.isSemver('1.2.3'));
  assert.ok(version.isSemver('0.1.0-rc1'));
  // "latest" is a tag, not a version — comparing against it would be nonsense.
  assert.ok(!version.isSemver('latest'));
  assert.ok(!version.isSemver(''));
  assert.ok(!version.isSemver(null));
  assert.ok(!version.isSemver('main'));
});

test('the build version does not come from the compose image-tag variable', () => {
  // docker-compose.yml reads ASTRODOCK_VERSION from the host .env to pick an
  // image tag, and every service does `env_file: .env` — so if the platform read
  // its own version from that name, a box pinned to :latest would report its
  // version as "latest". The baked-in value has its own name for that reason.
  const composeSrc = fs.readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
  assert.ok(composeSrc.includes('${ASTRODOCK_VERSION:-latest}'),
    'compose no longer selects the image tag this way — recheck the collision');
  const versionSrc = fs.readFileSync(new URL('../src/lib/version.js', import.meta.url), 'utf8');
  assert.ok(!/process\.env\.ASTRODOCK_VERSION\b/.test(versionSrc),
    'version.js must not read ASTRODOCK_VERSION: .env injects it into the container');
});

test('every package in the workspace reports the same version', () => {
  // They drifted nine releases behind the tags unnoticed, so a source build and
  // `astrodock --version` both claimed 0.0.6 while the platform was on 0.0.15.
  const files = ['../../../package.json', '../package.json', '../../admin/package.json',
    '../../../packages/cli/package.json', '../../../packages/schema/package.json',
    '../../../packages/auth-client/package.json'];
  const versions = files.map((f) => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8')).version);
  const unique = [...new Set(versions)];
  assert.strictEqual(unique.length, 1, `workspace versions disagree: ${versions.join(', ')}`);
});

test('the package version matches what the image build would stamp', () => {
  // The fallback for a source build. It said 0.1.0 while the released tags were
  // v0.0.x, which would have made the update check call a fresh checkout "ahead".
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(version.isSemver(pkg.version), `package.json version "${pkg.version}" is not a version`);
});

// ── the deploy worker is its own process ─────────────────────────────────────

console.log('\ndeploy worker configuration');

test('the worker hydrates the stored domain before computing an app environment', () => {
  // deploy-worker.js is FORKED, detached. The api and the runner server each call
  // applyBootstrapSettings() at startup; this one did not, so it computed every
  // app's environment with config.baseDomain === ''. That produced an empty
  // ASTRODOCK_BASE_DOMAIN, an ASTRODOCK_APP_URL truncated to "https://<slug>.",
  // and no ASTRODOCK_AUTHORIZE_URL at all — silently sending apps back to the
  // internal address that v0.0.15 existed to stop them using.
  //
  // Only reproducible when the domain came from the setup wizard rather than from
  // ASTRODOCK_BASE_DOMAIN, which is why running computeEnv in-process looked fine.
  const src = fs.readFileSync(new URL('../src/runner/deploy-worker.js', import.meta.url), 'utf8');
  const hydrate = src.indexOf('applyBootstrapSettings');
  const compute = src.indexOf('computeEnv(app, envVars)');
  assert.ok(hydrate > -1, 'the worker never hydrates the stored base domain');
  assert.ok(compute > -1, 'could not find the computeEnv call');
  assert.ok(hydrate < compute,
    'applyBootstrapSettings() must run BEFORE computeEnv, or the domain is still empty');
});

test('every process that computes an app environment hydrates first', () => {
  // Three processes: api, runner server, deploy worker. Two of them were right.
  for (const f of ['../server.js', '../src/runner/server.js', '../src/runner/deploy-worker.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /applyBootstrapSettings/, `${f} never hydrates the stored domain`);
  }
});

test('a frontend build is given its devDependencies', () => {
  // The build env sets NODE_ENV=production, and npm honours that by skipping
  // devDependencies whether or not you asked — so a frontend whose build tool
  // lives there (vite, esbuild, tsc: all of them) died at "vite: not found".
  const src = fs.readFileSync(new URL('../src/runner/deploy-worker.js', import.meta.url), 'utf8');
  assert.match(src, /--include=dev/,
    'the install command must ask for dev dependencies explicitly; NODE_ENV silently overrides');
  assert.match(src, /NODE_ENV: config\.env/, 'expected NODE_ENV in the build env — if it is gone, revisit this');
});

// ── the SPA and the API cannot both own a path ───────────────────────────────

console.log('\ndashboard routing');

test('no dashboard route is intercepted by the API', () => {
  // The admin host serves a single-page app, so any path Caddy sends to Express
  // is a path the app can never own. /login, /account and /health were all in
  // both lists: hard-loading them — a refresh, a bookmark, a new tab — reached
  // Express and answered "Cannot GET /login" instead of showing the page.
  const caddy = fs.readFileSync(new URL('../src/provision/caddy.js', import.meta.url), 'utf8');
  const appJsx = fs.readFileSync(new URL('../../admin/src/App.jsx', import.meta.url), 'utf8');

  const adminPaths = /const ADMIN_PATHS = \[([^\]]*)\]/.exec(caddy);
  assert.ok(adminPaths, 'could not find ADMIN_PATHS');
  const apiPaths = [...adminPaths[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  const spaRoutes = [...appJsx.matchAll(/path="(\/[a-z-]*)"/g)].map((m) => m[1]);
  assert.ok(spaRoutes.length > 5, `expected the dashboard's routes, found ${spaRoutes.length}`);

  const clashes = [];
  for (const route of spaRoutes) {
    for (const api of apiPaths) {
      // Caddy path matchers are exact unless they end in `*`, which is a prefix
      // match on everything before it. So `/setup/*` covers `/setup/x` but NOT
      // `/setup`, while `/login*` DOES cover `/login`.
      const matches = api.endsWith('*')
        ? route.startsWith(api.slice(0, -1))
        : route === api;
      if (matches) clashes.push(`${route} is served by the API rule ${api}`);
    }
  }
  assert.deepStrictEqual(clashes, [], 'the API would intercept these dashboard routes');
});

test('the setup block and the admin block route the same paths', () => {
  // They each kept their own copy once, and drifted — a route added to one
  // returned index.html from the other, which fails as a successful-looking
  // HTML response rather than as a 404.
  const caddy = fs.readFileSync(new URL('../src/provision/caddy.js', import.meta.url), 'utf8');
  const inlineLists = [...caddy.matchAll(/apiHandles\(\[/g)];
  assert.strictEqual(inlineLists.length, 0,
    'a block is listing paths inline instead of sharing ADMIN_PATHS');
});

// ── auth URLs an app is handed ───────────────────────────────────────────────

console.log('\nauth URLs given to apps');

{
  const { computeEnv } = require('../src/lib/env-compute.js');
  const app = {
    slug: 'demo', name: 'Demo', subdomain: 'demo', authMode: 'platform',
    databaseMode: 'none', storageMode: 'none', port: 39100,
    appSecret: 'sec', appJwtSecret: 'jwt'
  };

  test('the browser-facing authorize URL is public, not the internal one', () => {
    // The app redirects the USER'S BROWSER here. It used to be handed
    // http://api:3100 — a Docker network name no browser can resolve — so every
    // app that followed the documented pattern had an unreachable sign-in.
    const env = computeEnv(app, []);
    assert.ok(env.ASTRODOCK_AUTHORIZE_URL, 'no authorize URL was injected');
    assert.doesNotMatch(env.ASTRODOCK_AUTHORIZE_URL, /^https?:\/\/api[:/]/,
      'the browser was given the internal address');
    assert.match(env.ASTRODOCK_AUTHORIZE_URL, /^https?:\/\/auth\./,
      'the authorize URL should be on the auth host');
  });

  test('the token exchange keeps the internal address', () => {
    // Server-to-server, so it should not leave the box.
    const env = computeEnv(app, []);
    assert.match(env.ASTRODOCK_AUTH_URL, /api/, 'the code exchange should stay internal');
  });

  test('a public app is given no auth variables at all', () => {
    const env = computeEnv({ ...app, authMode: 'public' }, []);
    for (const k of ['ASTRODOCK_AUTH_URL', 'ASTRODOCK_AUTHORIZE_URL', 'ASTRODOCK_APP_SECRET']) {
      assert.strictEqual(env[k], undefined, `${k} leaked to a public app`);
    }
  });
}

// ── reserved subdomains ──────────────────────────────────────────────────────

console.log('\nreserved subdomains');

test('the reserved list covers every host the platform itself serves', () => {
  // A subdomain that collides with a platform host would be shadowed by it and
  // simply never resolve to the app — so the refusal has to be exhaustive.
  const src = fs.readFileSync(new URL('../src/lib/subdomains.js', import.meta.url), 'utf8');
  const block = /const RESERVED_SUBDOMAINS = new Map\(\[([\s\S]*?)\]\.filter/.exec(src);
  assert.ok(block, 'could not find the reserved list');
  const names = [...block[1].matchAll(/\['([a-z]+)',/g)].map((m) => m[1]);

  for (const required of ['admin', 'pages', 'auth', 'api', 'www', 'mail', 'ftp']) {
    assert.ok(names.includes(required), `"${required}" is not reserved`);
  }
});

test('every reserved name carries a reason', () => {
  // "Reserved" alone does not tell anyone whether it will ever be available.
  const src = fs.readFileSync(new URL('../src/lib/subdomains.js', import.meta.url), 'utf8');
  const block = /const RESERVED_SUBDOMAINS = new Map\(\[([\s\S]*?)\]\.filter/.exec(src);
  assert.ok(block, 'could not find the reserved list');
  const pairs = [...block[1].matchAll(/\[[^,]+,\s*'([^']*)'\]/g)].map((m) => m[1]);
  assert.ok(pairs.length >= 7, `expected a reason per name, found ${pairs.length}`);
  for (const reason of pairs) assert.ok(reason.length > 4, `reason too thin: "${reason}"`);
});

// ── the suite must not depend on the shell it is run from ────────────────────

console.log('\nagent-facing docs');

test('the root AGENTS.md is a pointer, not a second copy of the contract', () => {
  // It was byte-identical to the docs repo's copy, with nothing keeping it that
  // way. Two copies of a contract nobody diffs is a contract that is wrong in one
  // of them. Keep this file short and pointing outward.
  const src = fs.readFileSync(new URL('../../../AGENTS.md', import.meta.url), 'utf8');
  assert.ok(src.includes('docs.astrodock.ai/AGENTS.md'),
    'must point at the canonical contract');
  assert.ok(src.split('\n').length < 60,
    'this is a pointer; the contract itself belongs in astrodock-docs');
  assert.ok(!/```json/.test(src),
    'a manifest example here means the contract is being duplicated again');
});

console.log('\ntest hygiene');

test('no integration test defaults its admin credentials from the environment', () => {
  // Three separate files seeded the admin with `ASTRODOCK_ADMIN_PASSWORD ||= ...`
  // and then logged in with a hard-coded literal. On a bare shell the two agreed
  // and everything passed; anywhere the variable was already set — every CI run —
  // the seed and the login disagreed and the suite failed with "Authentication
  // required". It went unnoticed for weeks because it never failed locally.
  const dir = new URL('.', import.meta.url);
  const offenders = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.mjs')) continue;
    const src = fs.readFileSync(new URL(name, dir), 'utf8');
    for (const [i, line] of src.split('\n').entries()) {
      if (/process\.env\.ASTRODOCK_ADMIN_(EMAIL|PASSWORD)\s*\|\|=/.test(line)) {
        offenders.push(`${name}:${i + 1}`);
      }
    }
  }
  assert.deepStrictEqual(offenders, [],
    `these pick up ambient credentials instead of pinning their own: ${offenders.join(', ')}`);
});

console.log('\noutbound request guard');

const netGuard = require('../src/lib/net-guard.js');
const trustedProxy = require('../src/lib/trusted-proxy.js');

test('private, loopback, link-local and mapped addresses are refused', () => {
  for (const a of ['127.0.0.1', '10.0.0.5', '172.20.1.2', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe']) {
    assert.strictEqual(netGuard.isPublicAddress(a), false, `${a} should be refused`);
  }
  for (const a of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.strictEqual(netGuard.isPublicAddress(a), true, `${a} should be allowed`);
  }
});

test('internal names and literal private hosts are refused before DNS', () => {
  for (const u of ['http://runner:3200/', 'http://postgres:5432', 'https://localhost/x', 'http://169.254.169.254/latest/',
    'https://[::ffff:7f00:1]/', 'https://metadata.google.internal/', 'ftp://example.com/', 'https://u:p@example.com/']) {
    assert.strictEqual(netGuard.checkUrl(u).ok, false, `${u} should be refused`);
  }
  assert.strictEqual(netGuard.checkUrl('http://example.com/x', { httpsOnly: true }).ok, false);
  assert.strictEqual(netGuard.checkUrl('https://hooks.slack.com/services/x').ok, true);
});

test('only Caddy (and loopback) may set X-Forwarded-For', () => {
  trustedProxy._set(['172.18.0.4']);
  assert.strictEqual(trustedProxy.isTrusted('172.18.0.4'), true);
  assert.strictEqual(trustedProxy.isTrusted('::ffff:172.18.0.4'), true);
  assert.strictEqual(trustedProxy.isTrusted('127.0.0.1'), true);
  assert.strictEqual(trustedProxy.isTrusted('172.18.0.9'), false, 'an app container is not a proxy');
  trustedProxy._set([]);
});


console.log('platform health');
{
  const ph = require('../src/lib/platform-health.js');
  const probe = (store, runner) => ({ database: { ok: true }, objectstore: store ? { ok: true } : { ok: false, error: 'x' }, runner: runner ? { ok: true } : { ok: false, error: 'fetch failed' } });
  const fresh = (startedAt) => ({ startedAt, failStreak: {}, wasDown: {} });

  test('failures in the first 90s after start are starting, never down, and raise no alert', () => {
    const st = fresh(0);
    for (const t of [1000, 11000, 21000, 80000]) {
      const snap = probe(false, false);
      assert.deepStrictEqual(ph.assess(snap, st, t), []);
      assert.strictEqual(snap.objectstore.starting, true);
      assert.strictEqual(snap.runner.starting, true);
    }
    const ok = probe(true, true);
    assert.deepStrictEqual(ph.assess(ok, st, 90000), [], 'recovering from starting is not a recovery alert');
  });

  test('after the grace, two failures in a row count as down and alert once; recovery alerts once', () => {
    const st = fresh(0);
    const t0 = ph.STARTUP_GRACE_MS + 1000;
    const a = probe(true, false);
    assert.deepStrictEqual(ph.assess(a, st, t0), []);
    assert.strictEqual(a.runner.starting, true);
    const b = probe(true, false);
    assert.deepStrictEqual(ph.assess(b, st, t0 + 10000), [{ dep: 'runner', down: true, error: 'fetch failed' }]);
    assert.strictEqual(b.runner.starting, undefined);
    assert.deepStrictEqual(ph.assess(probe(true, false), st, t0 + 20000), [], 'still down: no repeat alert');
    assert.deepStrictEqual(ph.assess(probe(true, true), st, t0 + 30000), [{ dep: 'runner', down: false }]);
  });

  test('a failure that starts during the grace and outlasts it becomes down', () => {
    const st = fresh(0);
    ph.assess(probe(false, true), st, 80000);
    assert.deepStrictEqual(ph.assess(probe(false, true), st, ph.STARTUP_GRACE_MS + 1),
      [{ dep: 'objectstore', down: true, error: 'x' }]);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
