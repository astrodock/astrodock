'use strict';

const express = require('express');
const { eq, asc, and, isNull, gt } = require('drizzle-orm');
const { db, schema } = require('../db');
const { requirePermission } = require('../middleware/auth');
const { hashPassword } = require('../lib/passwords');
const roles = require('../lib/roles');
const invites = require('../lib/invites');
const accountEmail = require('../lib/account-email');
const sessions = require('../lib/sessions');
const mobile = require('../lib/mobile');
const { emitEvent, actorFromAuth } = require('../lib/events');
const { requireApproval } = require('../lib/approvals');

const router = express.Router();
// Agent keys CAN manage end users now, but never operators — enforced per-request
// in guardTarget below, since the distinction is about the target, not the caller.
router.use(requirePermission('users:read'));

function publicUser(u) {
  if (!u) return u;
  const { passwordHash, totpSecret, totpLastStep, ...rest } = u;
  return { ...rest, isOperator: !!u.operatorRole, hasPassword: !!u.passwordHash };
}

/**
 * May this caller act on this target?
 *
 * Two separate rules, because a key and a person are limited differently:
 *   • a KEY may only touch end users, and never its own principal. A key scoped
 *     to some apps may only touch access to those apps, and may only change an
 *     account as a whole (password, email, deletion) when every app that account
 *     can reach is one of them.
 *   • a PERSON is bound by role — only an owner may change an owner
 */
async function guardTarget(req, target, { appSlug = null, grant = false } = {}) {
  if (req.auth.type !== 'token') return roles.canManageUser({ role: req.auth.role }, target);
  let verdict = roles.keyCanManageUser(req.auth, target);
  // Adding one app is the exception: allowed, but only through a person
  // (roles.keyGrantNeedsPerson). The route checks the approval.
  if (!verdict.ok && grant && appSlug) verdict = { ok: true, needsPerson: true };
  if (!verdict.ok) return verdict;
  const scope = Array.isArray(req.auth.appScope) ? req.auth.appScope : [];
  if (!scope.length) return verdict;
  if (appSlug) {
    return scope.includes(appSlug) ? verdict : { ok: false, reason: 'This key is not scoped to that app.' };
  }
  const access = Array.isArray(target.appAccess) ? target.appAccess : [];
  // An account with no apps yet is someone's pending invite. It belongs to the
  // app that invited them, so only that app's key may change it; an empty list
  // would otherwise be inside every key's scope.
  if (!access.length) {
    const pending = await db.select({ slug: schema.apps.slug }).from(schema.userInvites)
      .innerJoin(schema.apps, eq(schema.userInvites.appId, schema.apps.id))
      .where(and(eq(schema.userInvites.userId, target.id), isNull(schema.userInvites.redeemedAt), gt(schema.userInvites.expiresAt, new Date())));
    return pending.some((p) => scope.includes(p.slug))
      ? verdict
      : { ok: false, reason: 'This account is not waiting on an invite to this key\'s app, so the key cannot change it.' };
  }
  if (access.every((s) => scope.includes(s))) return verdict;
  return { ok: false, reason: 'This person uses apps outside this key\'s scope, so the key cannot change their account.' };
}

function refuse(res, verdict) {
  return res.status(403).json({ error: verdict.reason });
}

/**
 * Can this caller see this person? A key limited to some apps sees only the
 * people who use one of them. Listing everyone handed any one-app key the name
 * and address of every person on the platform, which is what someone who got
 * their app installed here would want first.
 */
function visibleTo(auth, user) {
  if (auth.type !== 'token') return true;
  const scope = Array.isArray(auth.appScope) ? auth.appScope : [];
  if (!scope.length) return true;
  const access = Array.isArray(user.appAccess) ? user.appAccess : [];
  return access.some((s) => scope.includes(s));
}

// List
router.get('/', async (req, res) => {
  const users = await db.select().from(schema.users).orderBy(asc(schema.users.name));
  res.json({ users: users.filter((u) => visibleTo(req.auth, u)).map(publicUser) });
});

// Get one
router.get('/:id', async (req, res) => {
  const rows = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!rows[0] || !visibleTo(req.auth, rows[0])) return res.status(404).json({ error: 'User not found' });
  res.json({ user: publicUser(rows[0]) });
});

// Giving an app someone who already has an account hands that app their identity
// the next time they sign in, so a key has to have it approved (lib/approvals).
// Inviting a new address does not: there is nobody there yet.
async function existingByEmail(email) {
  const addr = String(email || '').toLowerCase().trim();
  if (!addr) return null;
  const [row] = await db.select().from(schema.users).where(eq(schema.users.email, addr)).limit(1);
  return row || null;
}

const approveAccess = requireApproval({
  kind: 'user.access',
  scope: 'users:write',
  describe: async (req) => {
    const app = req.params.appSlug || req.body?.appId;
    const target = req.params.id
      ? (await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1))[0]
      : await existingByEmail(req.body?.email);
    if (!target || !app) return null;
    // Requests the route will refuse anyway do not get an approval to wait on.
    // Granting one app by id is the exception for operators and the key's own
    // principal (roles.keyGrantNeedsPerson); inviting by email is not.
    const grant = Boolean(req.params.id && req.params.appSlug);
    if (!grant && !roles.keyCanManageUser(req.auth, target).ok) return null;
    const scope = Array.isArray(req.auth.appScope) ? req.auth.appScope : [];
    if (scope.length && !scope.includes(app)) return null;
    const already = Array.isArray(target.appAccess) && target.appAccess.includes(app);
    if (already) return null;
    return {
      summary: `Give "${app}" access to ${target.email}, who already has an account`,
      details: { app, email: target.email, name: target.name, otherApps: (target.appAccess || []).length }
    };
  }
});

// A person changing who can sign in, or as what, confirms it is them first. A
// stolen session past its confirmation window used to be enough to plant a
// permanent owner login. Keys are the credential themselves (lib/sessions).
function confirmed(req, res) {
  let ok = false;
  sessions.requireRecentAuth(req, res, () => { ok = true; });
  return ok;
}

// Who changed whom, in Activity. None of these used to be recorded.
function auditUser(req, type, target, message, severity = 'warning') {
  emitEvent({
    category: 'audit', type, severity, ...actorFromAuth(req.auth), ip: req.ip || '',
    targetType: 'user', targetId: target.id, message
  }).catch(() => {});
}

// The owners who can still sign in. Counting deactivated ones let the last
// active owner be removed.
async function activeOwnerCount() {
  const all = await db.select({ role: schema.users.operatorRole, active: schema.users.isActive }).from(schema.users);
  return all.filter((u) => u.role === 'owner' && u.active).length;
}

// Create
router.post('/', requirePermission('users:write'), async (req, res) => {
  // A key limited to some apps cannot make accounts with a password it chose:
  // it could claim someone's address before they ever sign up. It can invite.
  if (req.auth.type === 'token' && Array.isArray(req.auth.appScope) && req.auth.appScope.length) {
    return res.status(403).json({ error: 'A key limited to apps cannot create accounts. Use an invite instead.' });
  }
  if (!confirmed(req, res)) return;
  const { email, name, password } = req.body || {};
  if (!email || !name || !password) return res.status(400).json({ error: 'email, name, and password are required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const normEmail = String(email).toLowerCase().trim();
  const existing = await db.select().from(schema.users).where(eq(schema.users.email, normEmail)).limit(1);
  if (existing[0]) return res.status(409).json({ error: 'A user with this email already exists' });

  const passwordHash = await hashPassword(password);
  const rows = await db.insert(schema.users).values({ email: normEmail, name, passwordHash }).returning();
  auditUser(req, 'user.created', rows[0], `Created the account ${normEmail}`, 'info');
  res.status(201).json({ user: publicUser(rows[0]) });
});

// Invite
//
// The other way to make an end user, and the one to prefer. Creating an account
// through POST / means choosing a password for another person and then having
// to send it to them; this creates the account with no credential and no
// access, and hands back a single-use link so they can set up their own.
//
// The link is returned rather than emailed. Sending it is the app's job: an
// invite to Valise should arrive as an email from Valise, in Valise's voice,
// not as a generic message from the platform the app happens to run on.
// Text fields only. A list as appId used to pass the approval check (the list
// is not in the key's app scope, so no approval was asked for) and then be
// turned into the app's slug by the handler.
function textFields(...keys) {
  return (req, res, next) => {
    for (const k of keys) {
      const v = req.body?.[k];
      if (v !== undefined && v !== null && typeof v !== 'string') return res.status(400).json({ error: `"${k}" must be text` });
    }
    next();
  };
}

router.post('/invite', requirePermission('users:write'), textFields('email', 'name', 'appId', 'invitedByName', 'redirectTo'), approveAccess, async (req, res) => {
  const { email, name, appId, invitedByName, redirectTo, ttlDays } = req.body || {};
  if (!email || !appId) return res.status(400).json({ error: 'email and appId are required' });

  const appRows = await db.select().from(schema.apps).where(eq(schema.apps.slug, String(appId))).limit(1);
  const app = appRows[0];
  if (!app) return res.status(404).json({ error: 'No app with that slug' });

  // A key is scoped to a set of apps; inviting someone into an app it has no
  // business touching is a privilege escalation with extra steps.
  if (req.auth.type === 'token') {
    const scope = Array.isArray(req.auth.appScope) ? req.auth.appScope : [];
    if (scope.length && !scope.includes(app.slug)) {
      return res.status(403).json({ error: 'This key is not scoped to that app.' });
    }
  }

  // Inviting an existing account is how it gets one more app. For a key, that
  // account has to be one the key could manage anyway: never an operator.
  if (req.auth.type === 'token') {
    const addr = String(email).toLowerCase().trim();
    const [existing] = await db.select().from(schema.users).where(eq(schema.users.email, addr)).limit(1);
    if (existing) {
      const verdict = roles.keyCanManageUser(req.auth, existing);
      if (!verdict.ok) return refuse(res, verdict);
    }
  }

  try {
    const r = await invites.create({
      email, name, app, invitedByName, redirectTo, ttlDays
    });
    // An operator is never created or elevated here. Redeeming cannot replace a
    // credential the account already has (routes/invites.js), so the worst an
    // invite can do is give an existing account access to one more app.
    res.status(201).json({
      url: r.url,
      expiresAt: r.invite.expiresAt,
      user: publicUser(r.user),
      existingUser: r.existingUser
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Update
router.patch('/:id', requirePermission('users:write'), async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!target) return res.status(404).json({ error: 'User not found' });

  const verdict = await guardTarget(req, target);
  if (!verdict.ok) return refuse(res, verdict);

  const { name, isActive, operatorRole, email } = req.body || {};
  // Types first. A string "false" used to skip the checks below and still be
  // stored as false by Postgres.
  if (isActive !== undefined && typeof isActive !== 'boolean') return res.status(400).json({ error: 'isActive must be true or false' });
  if (operatorRole !== undefined && operatorRole !== null && typeof operatorRole !== 'string') return res.status(400).json({ error: 'operatorRole must be a role name or null' });
  if (name !== undefined && typeof name !== 'string') return res.status(400).json({ error: 'name must be text' });
  if (email !== undefined && typeof email !== 'string') return res.status(400).json({ error: 'email must be text' });

  const roleChanges = operatorRole !== undefined && operatorRole !== target.operatorRole;
  const activeChanges = isActive !== undefined && isActive !== target.isActive;
  const operatorEmailChanges = !!target.operatorRole && email !== undefined && accountEmail.normalize(email) !== target.email;
  if ((roleChanges || activeChanges || operatorEmailChanges) && !confirmed(req, res)) return;

  const update = { updatedAt: new Date() };
  if (name !== undefined) update.name = name;
  if (isActive !== undefined) update.isActive = isActive;

  if (operatorRole !== undefined) {
    // Granting dashboard access is a privilege change, so it is a person's call —
    // never a key's, whatever scopes it holds.
    if (req.auth.type === 'token') {
      return res.status(403).json({ error: 'Access keys cannot grant or change operator access.' });
    }
    if (operatorRole !== null && !roles.ROLES[operatorRole]) {
      return res.status(400).json({ error: `Unknown role. Choose one of: ${Object.keys(roles.ROLES).join(', ')}` });
    }
    if (operatorRole === 'owner' && req.auth.role !== 'owner') {
      return res.status(403).json({ error: 'Only an owner can make someone else an owner.' });
    }
    // Never remove the last owner: an install with none has nobody who can undo
    // anything, and no path back short of editing the database.
    if (target.operatorRole === 'owner' && operatorRole !== 'owner' && target.isActive && await activeOwnerCount() <= 1) {
      return res.status(400).json({ error: 'This is the only owner. Make someone else an owner first.' });
    }
    update.operatorRole = operatorRole;
    update.isAdmin = !!operatorRole; // keep the legacy flag consistent
  }

  // Same reasoning for deactivation as for demotion.
  if (isActive === false && target.operatorRole === 'owner' && target.isActive && await activeOwnerCount() <= 1) {
    return res.status(400).json({ error: 'This is the only active owner.' });
  }

  // The sign-in address. Previously unchangeable here and everywhere else, which
  // made a typo in an invite permanent — and the address is also what Google
  // linking matches on for a first sign-in, so a wrong one locked someone out of
  // the account they were invited to. Applied without a confirmation round trip
  // on purpose: the address is wrong precisely because nobody can read mail
  // there. A person changing their OWN address does have to prove it; that path
  // is in lib/account-email.
  // Applied after every check above passes, so a refused role change no longer
  // leaves the address changed.
  if (email !== undefined && accountEmail.normalize(email) !== target.email) {
    try {
      await accountEmail.setByOperator({
        userId: target.id,
        newEmail: email,
        actor: req.auth.type === 'token' ? (req.auth.name || 'key') : (req.auth.email || 'operator')
      });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }


  const rows = await db.update(schema.users).set(update).where(eq(schema.users.id, req.params.id)).returning();
  // Losing the dashboard, or the account, ends the sessions that came with it.
  // A role change otherwise takes effect on the next request, since the role is
  // read from the account each time.
  if (isActive === false || (operatorRole !== undefined && operatorRole !== target.operatorRole)) {
    await sessions.revokeAllFor(target.id).catch(() => {});
  }
  if (roleChanges) auditUser(req, 'user.role_changed', target, `Changed ${target.email} from ${target.operatorRole || 'app user'} to ${operatorRole || 'app user'}`, 'critical');
  if (activeChanges) auditUser(req, isActive ? 'user.activated' : 'user.deactivated', target, `${isActive ? 'Turned on' : 'Turned off'} ${target.email}`);
  res.json({ user: publicUser(rows[0]) });
});

// Delete
router.delete('/:id', requirePermission('users:write'), async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!target) return res.status(404).json({ error: 'User not found' });
  const verdict = await guardTarget(req, target);
  if (!verdict.ok) return refuse(res, verdict);
  if (target.operatorRole && !confirmed(req, res)) return;
  if (target.operatorRole === 'owner' && target.isActive && await activeOwnerCount() <= 1) {
    return res.status(400).json({ error: 'This is the only active owner. Make someone else an owner first.' });
  }
  await sessions.revokeAllFor(target.id).catch(() => {});
  auditUser(req, 'user.deleted', target, `Deleted ${target.email}`);
  const rows = await db.delete(schema.users).where(eq(schema.users.id, req.params.id)).returning();
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  res.status(204).end();
});

// Reset password
router.post('/:id/reset-password', requirePermission('users:write'), async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!target) return res.status(404).json({ error: 'User not found' });
  const verdict = await guardTarget(req, target);
  if (!verdict.ok) return refuse(res, verdict);
  if (!confirmed(req, res)) return;
  const { newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || newPassword.length < 8) return res.status(400).json({ error: 'newPassword must be at least 8 characters' });
  const passwordHash = await hashPassword(newPassword);
  const rows = await db.update(schema.users).set({ passwordHash, updatedAt: new Date() }).where(eq(schema.users.id, req.params.id)).returning();
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  // Whoever was signed in with the old password is signed out.
  await sessions.revokeAllFor(target.id).catch(() => {});
  auditUser(req, 'user.password_reset', target, `Reset the password of ${target.email}`);
  res.status(204).end();
});

// Grant app access
router.put('/:id/access/:appSlug', requirePermission('users:write'), approveAccess, async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!target) return res.status(404).json({ error: 'User not found' });
  const verdict = await guardTarget(req, target, { appSlug: req.params.appSlug, grant: true });
  if (!verdict.ok) return refuse(res, verdict);
  if (verdict.needsPerson) {
    const had = Array.isArray(target.appAccess) && target.appAccess.includes(req.params.appSlug);
    if (had) return res.status(204).end();
    // Approvals can be switched off for the whole platform. This grant still
    // needs one: without it a key could hand its own principal any app.
    if (!req.approval) {
      return res.status(403).json({ error: 'A key can give this account an app only with a person\'s approval, and agent approvals are switched off.' });
    }
    // The approver stands in for the person who would make this change in the
    // dashboard, so they are held to the same rule: only an owner for an owner.
    const [decider] = await db.select().from(schema.users).where(eq(schema.users.id, req.approval.decidedByUserId)).limit(1);
    const allowed = decider ? roles.canManageUser({ role: decider.operatorRole }, target) : { ok: false, reason: 'The approver no longer exists.' };
    if (!allowed.ok) return refuse(res, allowed);
  }
  const rows = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  const user = rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });
  const access = new Set(Array.isArray(user.appAccess) ? user.appAccess : []);
  access.add(req.params.appSlug);
  await db.update(schema.users).set({ appAccess: [...access], updatedAt: new Date() }).where(eq(schema.users.id, user.id));
  res.status(204).end();
});

// Revoke app access
router.delete('/:id/access/:appSlug', requirePermission('users:write'), async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!target) return res.status(404).json({ error: 'User not found' });
  const verdict = await guardTarget(req, target, { appSlug: req.params.appSlug });
  if (!verdict.ok) return refuse(res, verdict);
  const rows = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  const user = rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });
  const access = (Array.isArray(user.appAccess) ? user.appAccess : []).filter((s) => s !== req.params.appSlug);
  await db.update(schema.users).set({ appAccess: access, updatedAt: new Date() }).where(eq(schema.users.id, user.id));
  res.status(204).end();
});

// Phones signed in to the mobile app. Revoking one signs it out at its next
// request and stops its notifications.
router.get('/:id/devices', async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  // Same visibility as the person themselves: a key cannot list an operator's
  // devices, or those of someone outside its apps.
  if (!target || !visibleTo(req.auth, target)) return res.status(404).json({ error: 'User not found' });
  res.json({ devices: await mobile.listDevices(target.id) });
});

router.delete('/:id/devices/:deviceId', requirePermission('users:write'), async (req, res) => {
  const [target] = await db.select().from(schema.users).where(eq(schema.users.id, req.params.id)).limit(1);
  if (!target) return res.status(404).json({ error: 'User not found' });
  const verdict = await guardTarget(req, target);
  if (!verdict.ok) return refuse(res, verdict);
  if (!/^[0-9a-f-]{36}$/i.test(req.params.deviceId)) return res.status(404).json({ error: 'Device not found' });
  const device = await mobile.revokeDevice({ userId: target.id, deviceId: req.params.deviceId });
  if (!device) return res.status(404).json({ error: 'Device not found' });
  emitEvent({
    category: 'auth', type: 'mobile.device_revoked', severity: 'info',
    ...actorFromAuth(req.auth), ip: req.ip, targetType: 'user', targetId: target.id,
    message: `signed ${target.email} out on ${device.name || 'a phone'}`,
    meta: { deviceId: device.id, by: 'operator' }
  }).catch(() => {});
  res.status(204).end();
});

module.exports = router;
