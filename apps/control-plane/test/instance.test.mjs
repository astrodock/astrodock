// Running more than one instance, end to end over real HTTP:
//   - pending `astrodock login` sign-ins listed next to approvals, with history
//   - whether an account can approve at all (canApprove)
//   - the instance name: the setting, who may change it, where it is returned
// Integration — needs a live Postgres. Run: node test/instance.test.mjs
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const CP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(CP, 'server.js'));
process.env.ASTRODOCK_BASE_DOMAIN ||= 'localhost';
process.env.ASTRODOCK_ADMIN_JWT_SECRET ||= 'test-jwt-secret';
process.env.ASTRODOCK_SECRET_KEY ||= '0'.repeat(64);
process.env.ASTRODOCK_TLS_MODE ||= 'off';
process.env.ASTRODOCK_RUNNER_TOKEN ||= 'test-runner-token';
const { app } = require(path.join(CP, 'server.js'));
const { db, schema, close } = require(CP + '/src/db/index.js');
const { eq, inArray } = require('drizzle-orm');
const totp = require(CP + '/src/lib/totp.js');
const sealedLib = require(CP + '/src/lib/sealed.js');
const srv = app.listen(0); await new Promise((r) => srv.once('listening', r));
const B = 'http://127.0.0.1:' + srv.address().port;
let p = 0, f = 0;
const t = async (n, fn) => { try { await fn(); console.log('  ok  ' + n); p++; } catch (e) { console.error('  FAIL ' + n + '\n       ' + e.message); f++; } };
const A = (c, m) => { if (!c) throw new Error(m || 'failed'); };
const J = async (m, u, b, tok) => {
  const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: b ? JSON.stringify(b) : undefined });
  return { s: r.status, d: await r.json().catch(() => ({})) };
};

const EMAILS = ['own@instance.test', 'adm@instance.test', 'view@instance.test'];
const NAME_KEY = 'platform.instance_name';
async function cleanup() {
  const ids = (await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.email, EMAILS))).map((u) => u.id);
  if (ids.length) await db.delete(schema.webauthnCredentials).where(inArray(schema.webauthnCredentials.userId, ids));
  await db.delete(schema.users).where(inArray(schema.users.email, EMAILS));
  await db.delete(schema.cliLogins);
  await db.delete(schema.platformSettings).where(eq(schema.platformSettings.key, NAME_KEY));
}
await cleanup();
// One owner per install: anyone left as owner by another suite steps down.
await db.update(schema.users).set({ operatorRole: 'admin' }).where(eq(schema.users.operatorRole, 'owner'));
const { hashPassword } = require(CP + '/src/lib/passwords.js');
const ph = await hashPassword('correct-horse-battery');
const [owner] = await db.insert(schema.users).values({ email: 'own@instance.test', name: 'Own', passwordHash: ph, isActive: true, isAdmin: true, operatorRole: 'owner' }).returning();
await db.insert(schema.users).values({ email: 'adm@instance.test', name: 'Adm', passwordHash: ph, isActive: true, isAdmin: true, operatorRole: 'admin' });
await db.insert(schema.users).values({ email: 'view@instance.test', name: 'View', passwordHash: ph, isActive: true, isAdmin: true, operatorRole: 'viewer' });
const login = async (email) => (await J('POST', '/admin/login', { email, password: 'correct-horse-battery' })).d.token;
const OWN = await login('own@instance.test');
const ADM = await login('adm@instance.test');
const VIEW = await login('view@instance.test');
const KEY = (await J('POST', '/admin/tokens', { name: 'agent-all', preset: 'agentAccount' }, OWN)).d.token;

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const { publicKey } = crypto.generateKeyPairSync('x25519');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), publicKey: sealedLib.rawPublicKey(publicKey) };
};
const manifest = (slug) => ({
  schemaVersion: '1', slug, name: 'Budget Tool', subdomain: slug, source: { branch: 'main' },
  runtime: { type: 'node' }, auth: { mode: 'platform' }, database: { mode: 'none' }, storage: { mode: 'none' }, env: []
});
const startLogin = async (client, m) => {
  const k = pkce();
  const s = await J('POST', '/cli/login/start', { codeChallenge: k.challenge, clientPublicKey: k.publicKey, client, manifest: m });
  A(s.s === 200 || s.s === 201, `start: ${s.s} ${JSON.stringify(s.d)}`);
  return { k, s: s.d };
};

console.log('a password-only owner');
await t('cannot approve, and the account says so', async () => {
  const r = await J('GET', '/admin/account', null, OWN);
  A(r.s === 200 && r.d.canApprove === false && r.d.role === 'owner', JSON.stringify({ canApprove: r.d.canApprove, role: r.d.role }));
});
await t('a passkey added under another domain does not count', async () => {
  await db.insert(schema.webauthnCredentials).values({ userId: owner.id, credentialId: 'old-cred', publicKey: 'x', label: 'Old', rpId: 'admin.some-old-domain.example' });
  const r = await J('GET', '/admin/account', null, OWN);
  A(r.d.canApprove === false, 'a stale passkey made it approvable');
  const proof = await J('GET', '/admin/proof', null, OWN);
  A(proof.s === 200 && proof.d.passkey === false, JSON.stringify(proof.d));
});

console.log('\nsign-ins on the Approvals page');
let WAITING;
await t('a pending sign-in is listed with its check code, computer, folder and app', async () => {
  WAITING = await startLogin({ hostname: 'safe-laptop', folder: '/work/safe-budget' }, manifest('safe-budget'));
  const r = await J('GET', '/admin/cli-logins', null, OWN);
  A(r.s === 200, `${r.s} ${JSON.stringify(r.d)}`);
  const row = r.d.logins.find((l) => l.userCode === WAITING.s.userCode);
  A(row, 'not listed: ' + JSON.stringify(r.d.logins));
  A(row.checkCode === WAITING.s.checkCode, `check code ${row.checkCode} vs ${WAITING.s.checkCode}`);
  A(row.computer === 'safe-laptop' && row.folder === '/work/safe-budget', JSON.stringify(row));
  A(row.app && row.app.slug === 'safe-budget' && row.app.name === 'Budget Tool', JSON.stringify(row.app));
  A(row.status === 'pending' && row.createdAt, JSON.stringify(row));
});
await t('a listed row carries nothing that could collect the key', async () => {
  const r = await J('GET', '/admin/cli-logins', null, OWN);
  const text = JSON.stringify(r.d);
  A(!/deviceCode|codeChallenge|clientPublicKey|device_code/.test(text), 'leaks: ' + text);
  A(!text.includes(WAITING.k.challenge) && !text.includes(WAITING.k.publicKey), 'challenge or public key in the list');
});
await t('listing approves nothing: approving still needs a passkey or code', async () => {
  const r = await J('POST', `/admin/cli-logins/${WAITING.s.userCode}/approve`, { kind: 'account' }, OWN);
  A(r.s === 401 && r.d.code === 'proof_required', `${r.s} ${JSON.stringify(r.d)}`);
  const again = await J('GET', '/admin/cli-logins', null, OWN);
  A(again.d.logins.find((l) => l.userCode === WAITING.s.userCode)?.status === 'pending', 'it changed');
});
await t('only people who can give out keys see the list', async () => {
  A((await J('GET', '/admin/cli-logins', null, VIEW)).s === 403, 'a viewer saw it');
  A((await J('GET', '/admin/cli-logins', null, KEY)).s === 403, 'a key saw it');
  A((await J('GET', '/admin/cli-logins')).s === 401, 'anyone saw it');
  A((await J('GET', '/admin/cli-logins', null, ADM)).s === 200, 'an admin did not');
});
await t('answered and expired sign-ins move to History', async () => {
  const declined = await startLogin({ hostname: 'declined-box' });
  A((await J('POST', `/admin/cli-logins/${declined.s.userCode}/deny`, {}, OWN)).s === 200);
  const expired = await startLogin({ hostname: 'expired-box' });
  await db.update(schema.cliLogins).set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(schema.cliLogins.userCode, expired.s.userCode.replace('-', '')));

  const waiting = (await J('GET', '/admin/cli-logins', null, OWN)).d.logins.map((l) => l.userCode);
  A(waiting.includes(WAITING.s.userCode), 'the pending one left');
  A(!waiting.includes(declined.s.userCode) && !waiting.includes(expired.s.userCode), 'answered or expired still waiting');

  const hist = (await J('GET', '/admin/cli-logins?view=history', null, OWN)).d.logins;
  const d = hist.find((l) => l.userCode === declined.s.userCode);
  const e = hist.find((l) => l.userCode === expired.s.userCode);
  A(d && d.status === 'denied' && d.decidedBy?.email === 'own@instance.test', JSON.stringify(d));
  A(e && e.status === 'expired' && !e.decidedBy, JSON.stringify(e));
  A(!hist.some((l) => l.userCode === WAITING.s.userCode), 'the pending one is in history');
});

console.log('\nonce the owner has a second factor');
const begin = await J('POST', '/admin/account/totp/begin', {}, OWN);
await J('POST', '/admin/account/totp/confirm', { code: totp.codeForStep(begin.d.secret, totp.stepFor()) }, OWN);
async function code() {
  await db.update(schema.users).set({ totpLastStep: null }).where(eq(schema.users.id, owner.id));
  return totp.codeForStep(begin.d.secret, totp.stepFor());
}
await t('the account can approve', async () => {
  A((await J('GET', '/admin/account', null, OWN)).d.canApprove === true);
});
await t('an approved and collected sign-in shows in History as collected', async () => {
  const r = await J('POST', `/admin/cli-logins/${WAITING.s.userCode}/approve`, { kind: 'account', totp: await code() }, OWN);
  A(r.s === 200, `${r.s} ${JSON.stringify(r.d)}`);
  const poll = await J('POST', '/cli/login/poll', { deviceCode: WAITING.s.deviceCode, codeVerifier: WAITING.k.verifier });
  A(poll.s === 200 && poll.d.status === 'approved', JSON.stringify(poll.d));
  const hist = (await J('GET', '/admin/cli-logins?view=history', null, OWN)).d.logins;
  const row = hist.find((l) => l.userCode === WAITING.s.userCode);
  A(row && row.status === 'consumed' && row.collected === true && row.decidedBy?.email === 'own@instance.test', JSON.stringify(row));
});

console.log('\ninstance name');
await t('a new instance is called Astrodock, and anyone can read it', async () => {
  const r = await J('GET', '/setup/status');
  A(r.s === 200 && r.d.instanceName === 'Astrodock' && r.d.adminSubdomain, JSON.stringify(r.d));
});
await t('the owner can rename it, and it is returned everywhere it is read', async () => {
  const r = await J('PATCH', '/admin/settings', { updates: { [NAME_KEY]: '  SAFE   Budget ' } }, OWN);
  A(r.s === 200, `${r.s} ${JSON.stringify(r.d)}`);
  const s = r.d.settings.find((x) => x.key === NAME_KEY);
  A(s && s.value === 'SAFE Budget' && s.locked === false, JSON.stringify(s));
  A((await J('GET', '/setup/status')).d.instanceName === 'SAFE Budget', 'not on the public status');
  A((await J('GET', '/setup/status', null, OWN)).d.instanceName === 'SAFE Budget', 'not on the signed-in status');
  A((await J('GET', '/.well-known/astrodock.json')).d.name === 'SAFE Budget', 'not in mobile discovery');
  A(await require(CP + '/src/lib/instance.js').getName() === 'SAFE Budget', 'not from lib/instance');
});
await t('only the owner can change it; an admin sees it locked', async () => {
  const r = await J('PATCH', '/admin/settings', { updates: { [NAME_KEY]: 'Hijacked' } }, ADM);
  A(r.s === 403, `${r.s} ${JSON.stringify(r.d)}`);
  const s = (await J('GET', '/admin/settings', null, ADM)).d.settings.find((x) => x.key === NAME_KEY);
  A(s && s.locked === true && s.value === 'SAFE Budget', JSON.stringify(s));
  A((await J('PATCH', '/admin/settings', { updates: { [NAME_KEY]: 'Hijacked' } }, KEY)).s === 403, 'a key changed it');
});
await t('a blank name is refused, and control characters are removed', async () => {
  const blank = await J('PATCH', '/admin/settings', { updates: { [NAME_KEY]: '   ' } }, OWN);
  A(blank.s === 400, `${blank.s} ${JSON.stringify(blank.d)}`);
  const r = await J('PATCH', '/admin/settings', { updates: { [NAME_KEY]: 'Line\nBreak\u0007' } }, OWN);
  A(r.s === 200 && r.d.settings.find((x) => x.key === NAME_KEY).value === 'Line Break', JSON.stringify(r.d.settings.find((x) => x.key === NAME_KEY)));
});
await t('the setup wizard saves the name for the owner, and not for an admin', async () => {
  const settingsLib = require(CP + '/src/lib/settings.js');
  const wasDeferred = await settingsLib.isSetupDeferred();
  try {
    A((await J('POST', '/setup/defer', { instanceName: 'From the Wizard' }, ADM)).s === 200);
    A((await J('GET', '/setup/status')).d.instanceName === 'Line Break', 'an admin renamed it');
    A((await J('POST', '/setup/defer', { instanceName: 'From the Wizard' }, OWN)).s === 200);
    A((await J('GET', '/setup/status')).d.instanceName === 'From the Wizard', 'the owner did not');
  } finally {
    await settingsLib.setSetupDeferred(wasDeferred, 'test');
  }
});
await t('approval emails and alerts carry the name', async () => {
  const notifications = require(CP + '/src/lib/notifications.js');
  const render = notifications._internal?.renderEmail;
  A(typeof render === 'function', 'renderEmail is not exposed for tests');
  const hook = notifications._internal.webhookBody({ severity: 'info', category: 'system', type: 'x', message: 'Hi' }, 'slack', 'SAFE Budget');
  A(hook.text.startsWith('[SAFE Budget] INFO'), hook.text);
  const out = render({ severity: 'warning', category: 'system', type: 'x', message: 'Disk almost full' }, 'SAFE Budget');
  A(out.subject.startsWith('[SAFE Budget] WARNING'), out.subject);
});

await cleanup();
srv.close();
await close();
console.log(`\n${p} passed, ${f} failed`);
process.exit(f ? 1 : 0);
