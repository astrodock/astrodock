'use strict';

// Platform settings surface (admin JWT only — not exposed to scoped API tokens).
//   GET   /admin/settings         → operational settings (effective + source),
//                                    read-only infra diagnostics, readiness checks
//   PATCH /admin/settings         → set one or more operational overrides
//
// Mounted after the global express.json in server.js, so the body is already parsed.

const express = require('express');
const { requireAdmin, permit } = require('../middleware/auth');
const settings = require('../lib/settings');
const config = require('../config');
const { db, schema } = require('../db');
const { emitEvent } = require('../lib/events');

const router = express.Router();
router.use(requireAdmin);
// Reading is for anyone with settings:read (viewers included); every change needs
// settings:write, which only admins and owners hold.
router.use((req, res, next) => permit(req.method === 'GET' ? 'settings:read' : 'settings:write')(req, res, next));

router.get('/', async (req, res, next) => {
  try {
    res.json({
      settings: await settings.effective(req.auth.role),
      diagnostics: settings.diagnostics(),
      // The port-exposure card needs a round-trip to the runner (only it can see
      // the Docker socket), so it is appended to the synchronous checks.
      readiness: [...(await settings.readiness()), await settings.exposureCheck()],
      email: await require('../lib/email-config').describe()
    });
  } catch (err) { next(err); }
});

router.patch('/', async (req, res, next) => {
  try {
    // Turning on "require MFA" without holding a factor yourself locks you out on
    // the next sign-in, and there is nobody left to turn it back off.
    const body0 = req.body && typeof req.body === 'object' ? req.body : {};
    const updates0 = body0.updates && typeof body0.updates === 'object' ? body0.updates : body0;
    if (updates0['security.require_mfa'] === 'on' && req.auth?.sub) {
      const factors = require('../lib/auth-factors');
      const f = await factors.factorsFor(req.auth.sub).catch(() => null);
      if (f && !factors.hasSecondFactor(f)) {
        return res.status(400).json({
          error: 'Set up a passkey or authenticator app on your own account first — otherwise this would lock you out.'
        });
      }
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updates = body.updates && typeof body.updates === 'object' ? body.updates : body;

    // Switching off a protection is confirmed by the person, and recorded as
    // critical. One approval needs a passkey or authenticator code; turning every
    // approval off used to need nothing beyond a signed-in admin.
    const weakening = [];
    if (String(updates['security.agent_approvals'] ?? '') === 'off') weakening.push('security.agent_approvals');
    if (String(updates['security.require_mfa'] ?? '') === 'off') weakening.push('security.require_mfa');
    if (weakening.length) {
      let ok = false;
      require('../lib/sessions').requireRecentAuth(req, res, () => { ok = true; });
      if (!ok) return;
      emitEvent({
        category: 'audit', type: 'settings.protection_off', severity: 'critical',
        ...require('../lib/events').actorFromAuth(req.auth), ip: req.ip || '',
        message: `Turned off: ${weakening.join(', ')}`, meta: { keys: weakening }
      }).catch(() => {});
    }

    // Pointing the base domain at an app that cannot serve it produces a hostname
    // that answers nothing, and the operator finds out by visiting their own site.
    if (updates['routing.apex_app']) {
      const slug = String(updates['routing.apex_app']).trim();
      const { db, schema } = require('../db');
      const { eq } = require('drizzle-orm');
      const rows = await db.select().from(schema.apps).where(eq(schema.apps.slug, slug)).limit(1);
      if (!rows[0]) return res.status(400).json({ error: `There is no app called "${slug}".` });
      if (!rows[0].provisioned) {
        return res.status(400).json({
          error: `"${slug}" has not been set up yet. Provision it on its Settings tab, then point your domain at it.`
        });
      }
    }

    // A malformed redirect line would otherwise save cleanly and then quietly not
    // exist in the generated config. Refuse it here, naming the line.
    if (updates['routing.redirects'] !== undefined) {
      const { parseRedirects } = require('../provision/caddy');
      const { redirects, errors } = parseRedirects(updates['routing.redirects']);
      if (errors.length) return res.status(400).json({ error: errors.join(' ') });

      const reserved = require('./admin-apps').reservedReason;
      for (const r of redirects) {
        const why = reserved ? reserved(r.name) : null;
        if (why) return res.status(400).json({ error: `"${r.name}" is reserved — it is ${why}.` });
      }
    }

    if (updates['routing.apex_redirect'] !== undefined) {
      const t = String(updates['routing.apex_redirect'] || '').trim();
      if (t && !require('../provision/caddy').apexRedirectTarget(t)) {
        return res.status(400).json({ error: 'The address must start with http:// or https://, with no spaces or { }.' });
      }
      updates['routing.apex_redirect'] = t;
    }

    if (updates['artifacts.domain'] !== undefined) {
      const d = String(updates['artifacts.domain'] || '').trim().toLowerCase();
      if (d && !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(d)) return res.status(400).json({ error: 'The artifacts domain must be a domain name, like adock.app.' });
      if (process.env.ASTRODOCK_ARTIFACTS_DOMAIN) return res.status(409).json({ error: 'ASTRODOCK_ARTIFACTS_DOMAIN is set in the environment, which wins. Change it there.' });
      updates['artifacts.domain'] = d;
    }

    const ownerOnly = Object.keys(updates).filter((k) => settings.isOwnerOnly(k));
    if (ownerOnly.length && req.auth.role !== 'owner') {
      return res.status(403).json({ error: `Only the owner can change ${ownerOnly.join(', ')}.` });
    }

    const changed = [];
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'updates') continue;
      try { await settings.setSetting(key, value, req.auth.email); changed.push(key); }
      catch (err) { return res.status(400).json({ error: err.message }); }
    }
    if (changed.length) {
      emitEvent({
        category: 'audit', type: 'settings.update', severity: 'info',
        actorType: 'admin', actor: req.auth.email, ip: req.ip,
        targetType: 'setting', targetId: changed.join(','),
        message: `updated ${changed.join(', ')}`
      }).catch(() => {});
    }
    // These two are routing, not preferences: stored and not pushed, they do nothing.
    if (changed.includes('artifacts.domain')) {
      config.artifacts.domainOverride = updates['artifacts.domain'];
      config.applyRuntimeDomain({});
    }
    if (changed.some((k) => k.startsWith('routing.') || k === 'artifacts.domain')) {
      await require('../provision').reloadCaddyFromDb().catch(() => {});
    }
    res.json({ settings: await settings.effective(req.auth.role), updated: changed });
  } catch (err) { next(err); }
});

// ── Version + update check ───────────────────────────────────────────────────

router.get('/version', async (req, res) => {
  const updates = require('../lib/updates');
  // force=1 is the "Check now" button; the default read is served from cache so
  // opening Settings does not call out to GitHub every time.
  res.json(await updates.check({ force: req.query.force === '1' }));
});

// Applying an update is the most consequential button in the product: it replaces
// every running container. Step-up re-auth, and audited before it starts rather
// than after, since "after" may not arrive.
const { requireRecentAuth } = require('../lib/sessions');

router.get('/update/describe', async (req, res) => {
  try {
    const { runner } = require('../runner/client');
    const r = await runner.updateDescribe();
    res.status(r.status === 200 ? 200 : 502).json(r.body || { ok: false, reason: 'The runner did not answer.' });
  } catch (err) {
    res.json({ ok: false, reason: `The runner is unreachable, so an update cannot be started: ${err.message}` });
  }
});

// What has the updater recorded? The progress UI polls this.
//
// It previously watched only /health, waiting for the reported version to change
// — so it could detect success and nothing else. A refused pull, which changes
// nothing and is over in two seconds, looked identical to a slow restart right up
// until a five-minute timeout. The updater writes its outcome to the events table
// precisely so it can be read back; this reads it.
router.get('/update/status', async (req, res, next) => {
  try {
    const { desc, like } = require('drizzle-orm');
    const rows = await db.select().from(schema.events)
      .where(like(schema.events.type, 'update.%'))
      .orderBy(desc(schema.events.createdAt)).limit(5);
    const latest = rows[0] || null;
    res.json({
      latest: latest && {
        type: latest.type, severity: latest.severity, message: latest.message,
        meta: latest.meta || {}, at: latest.createdAt
      },
      recent: rows.map((r) => ({ type: r.type, at: r.createdAt })),
      version: require('../lib/version').resolve().version
    });
  } catch (err) { next(err); }
});

// Always a fresh confirmation, not merely a recent one. Signing in counts as a
// confirmation for fifteen minutes, which is right for most sensitive actions and
// wrong for this one: replacing every running container should ask every time,
// however recently you authenticated.
function requireFreshAuth(req, res, next) {
  if (req.auth?.type === 'token') return next();
  const at = req.auth?.reauthAt ? new Date(req.auth.reauthAt).getTime() : 0;
  if (at && Date.now() - at < 2 * 60 * 1000) return next();
  return res.status(403).json({
    error: 'Confirm it is you before updating the platform.',
    code: 'reauth_required'
  });
}

router.post('/update', permit('platform:write'), requireFreshAuth, async (req, res) => {
  const updates = require('../lib/updates');
  const version = require('../lib/version');
  try {
    const current = version.resolve();
    const target = (req.body?.toVersion || '').trim() || null;

    emitEvent({
      category: 'audit', type: 'update.requested', severity: 'critical',
      actorType: 'admin', actor: req.auth.email, ip: req.ip,
      targetType: 'platform', targetId: 'astrodock',
      message: `requested an update to ${target || 'the latest release'}`
    }).catch(() => {});

    const { runner } = require('../runner/client');
    const r = await runner.update({ toVersion: target, currentVersion: current.version, actor: req.auth.email });
    if (r.status !== 200) return res.status(r.status || 502).json(r.body || { error: 'The runner refused.' });

    updates._reset();   // the version it reports is about to change
    res.json({ ...r.body, note: 'The dashboard will go away for a minute while the platform restarts.' });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ── Mobile app and the push relay ────────────────────────────────────────────
// Registering is its own route rather than a settings PATCH: it calls out to
// the relay, and what comes back (the server secret) is written here and never
// typed by anyone. The registration code is passed through and not stored.

const push = require('../lib/push');

router.get('/mobile', async (req, res, next) => {
  try {
    res.json({
      enabled: await require('../lib/mobile').enabled(),
      ...(await push.status())
    });
  } catch (err) { next(err); }
});

router.post('/mobile/register', async (req, res) => {
  const { relayUrl, registrationCode } = req.body || {};
  try {
    const r = await push.register({ relayUrl, registrationCode, actor: req.auth.email });
    emitEvent({
      category: 'audit', type: 'push.relay_registered', severity: 'info',
      actorType: 'admin', actor: req.auth.email, ip: req.ip,
      targetType: 'setting', targetId: 'push.server_id',
      message: `registered with the push relay at ${r.relayUrl} as ${r.serverId}`
    }).catch(() => {});
    res.json({ enabled: await require('../lib/mobile').enabled(), ...(await push.status()) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── Email provider ───────────────────────────────────────────────────────────
// Kept off the generic settings PATCH: these carry credentials, so they are
// written through email-config (which encrypts them) and never read back out.

const emailConfig = require('../lib/email-config');
const { sendTestEmail } = require('../lib/email');

router.get('/email', async (req, res, next) => {
  try { res.json(await emailConfig.describe()); } catch (err) { next(err); }
});

router.put('/email', async (req, res, next) => {
  try {
    const described = await emailConfig.update(req.body || {}, req.auth.email);
    emitEvent({
      category: 'audit', type: 'settings.email_update', severity: 'info',
      actorType: 'admin', actor: req.auth.email, ip: req.ip,
      targetType: 'setting', targetId: 'email',
      message: `email delivery set to ${described.provider}`
    }).catch(() => {});
    res.json(described);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/email/test', async (req, res) => {
  const to = (req.body?.to || '').trim();
  try {
    res.json(await sendTestEmail(to));
  } catch (err) {
    // A failed test is the expected outcome of a wrong password or a blocked
    // port, so it is a 400 with the provider's own words — not a 500.
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
