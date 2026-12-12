'use strict';

// Reconcile the platform to match an app.json manifest. Additive and
// non-destructive: never overwrites secret VALUES, never deletes user-added env
// vars unless { prune: true }. Mirrors spec §3.2 "apply semantics".

const { eq, and, sql } = require('drizzle-orm');
const { validate, reservedCatalog } = require('@astrodock/schema');
const { db, schema } = require('../db');
const config = require('../config');
const { generateAppSecret, generateSecretHex } = require('./ids');
const { encryptSecret } = require('./crypto');
const { validSubdomain, reservedReason } = require('./subdomains');

async function nextPort() {
  const rows = await db.select({ port: schema.apps.port }).from(schema.apps);
  const max = rows.reduce((m, r) => Math.max(m, r.port || 0), config.basePort - 1);
  return Math.max(max + 1, config.basePort);
}

function structuralFromManifest(m) {
  return {
    name: m.name,
    description: m.description || '',
    subdomain: m.subdomain,
    runtimeType: m.runtime?.type || 'node',
    buildCommand: m.runtime?.buildCommand || 'npm run build',
    spa: m.runtime?.spa !== false,   // default true: unknown paths reach the client router
    // Stored raw, defaults applied at read time by feedback.configFor(). Keeping
    // the manifest's own shape means an app that says nothing keeps whatever the
    // platform's current opinion is, rather than being frozen to the defaults
    // that happened to apply the day it was first applied.
    feedbackConfig: m.feedback || {},
    dockerfile: m.runtime?.dockerfile || 'Dockerfile',
    branch: m.source?.branch || 'main',
    repoPath: m.source?.repoPath || '',
    authMode: m.auth?.mode || 'platform',
    authLoginPath: m.auth?.loginPath || '/api/login',
    databaseMode: m.database?.mode || 'none',
    storageMode: m.storage?.mode || 'none'
  };
}

// Ensure the reserved external-mode rows exist (so the gate + admin UI can track
// the operator-supplied values), and drop stale ones when modes change.
async function syncReservedRows(app) {
  const modes = { auth: app.authMode, database: app.databaseMode, storage: app.storageMode };
  const wanted = reservedCatalog(modes).filter((v) => v.source === 'user-required');
  const wantedKeys = new Set(wanted.map((v) => v.key));

  const existing = await db.select().from(schema.appEnvVars)
    .where(and(eq(schema.appEnvVars.appId, app.id), eq(schema.appEnvVars.kind, 'reserved')));
  const existingByKey = new Map(existing.map((r) => [r.key, r]));

  for (const v of wanted) {
    if (!existingByKey.has(v.key)) {
      await db.insert(schema.appEnvVars).values({
        appId: app.id, key: v.key, value: null, isSecret: v.secret, isRequired: true,
        description: 'Required because a resource is in external mode.', kind: 'reserved'
      });
    }
  }
  for (const r of existing) {
    if (!wantedKeys.has(r.key)) {
      await db.delete(schema.appEnvVars).where(eq(schema.appEnvVars.id, r.id));
    }
  }
}

// Sync declared env var rows from manifest.env[] — upsert declaration metadata,
// preserve any already-set values. With prune, remove declared rows not present
// in the manifest.
async function syncDeclaredRows(app, declared, prune) {
  const manifestKeys = new Set(declared.map((e) => e.key));
  const existing = await db.select().from(schema.appEnvVars)
    .where(and(eq(schema.appEnvVars.appId, app.id), eq(schema.appEnvVars.kind, 'declared')));
  const byKey = new Map(existing.map((r) => [r.key, r]));

  for (const e of declared) {
    const meta = {
      isSecret: !!e.secret,
      isRequired: !!e.required,
      defaultValue: e.secret ? null : (e.default ?? null),
      description: e.description || '',
      updatedAt: new Date()
    };
    if (byKey.has(e.key)) {
      await db.update(schema.appEnvVars).set(meta)
        .where(eq(schema.appEnvVars.id, byKey.get(e.key).id));
    } else {
      await db.insert(schema.appEnvVars).values({ appId: app.id, key: e.key, value: null, kind: 'declared', ...meta });
    }
  }

  if (prune) {
    for (const r of existing) {
      if (!manifestKeys.has(r.key)) {
        await db.delete(schema.appEnvVars).where(eq(schema.appEnvVars.id, r.id));
      }
    }
  }
}

/**
 * Apply a parsed app.json manifest.
 * @returns {Promise<{ app: object, created: boolean }>}
 * @throws {Error} with .status + .errors on validation failure
 */
async function applyManifest(manifest, { prune = false } = {}) {
  const { valid, errors } = validate(manifest);
  if (!valid) {
    const err = new Error('app.json failed validation');
    err.status = 400; err.errors = errors;
    throw err;
  }

  const rows = await db.select().from(schema.apps).where(eq(schema.apps.slug, manifest.slug)).limit(1);
  let app = rows[0];
  // The schema checks the label's shape; the platform's own hosts are checked
  // here. Without it a manifest could claim `admin` or `auth`, and every Caddy
  // reload after that fails on the duplicate site. An existing app that already
  // holds a now-reserved name keeps it; only a change is checked.
  if ((!rows[0] || rows[0].subdomain !== manifest.subdomain) && !validSubdomain(String(manifest.subdomain))) {
    const why = reservedReason(String(manifest.subdomain).toLowerCase());
    const err = new Error(why
      ? `subdomain "${manifest.subdomain}" is reserved (${why})`
      : `subdomain "${manifest.subdomain}" is not a valid name`);
    err.status = 400; err.errors = [{ path: 'subdomain', message: err.message }];
    throw err;
  }

  let created = false;
  let appSecretPlain;

  if (!app) {
    appSecretPlain = generateAppSecret();
    // Serialize creates with an advisory lock so concurrent applies can't collide
    // on a port or duplicate the subdomain (atomic check + assign + insert).
    app = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(4242)`);
      const subClash = await tx.select().from(schema.apps).where(eq(schema.apps.subdomain, manifest.subdomain)).limit(1);
      if (subClash[0]) { const e = new Error(`subdomain "${manifest.subdomain}" is already in use`); e.status = 409; throw e; }
      const portRows = await tx.select({ port: schema.apps.port }).from(schema.apps);
      const port = Math.max(config.basePort - 1, ...portRows.map((r) => r.port || 0)) + 1;
      const inserted = await tx.insert(schema.apps).values({
        slug: manifest.slug,
        port,
        appSecret: encryptSecret(appSecretPlain),
        appJwtSecret: encryptSecret(generateSecretHex(32)),
        ...structuralFromManifest(manifest)
      }).returning();
      return inserted[0];
    });
    created = true;
  } else {
    const updated = await db.update(schema.apps)
      .set({ ...structuralFromManifest(manifest), updatedAt: new Date() })
      .where(eq(schema.apps.id, app.id)).returning();
    app = updated[0];
  }

  await syncReservedRows(app);
  await syncDeclaredRows(app, manifest.env || [], prune);
  const redirectUris = await syncRedirectUris(app, manifest, created);

  return { app, created, appSecret: appSecretPlain, redirectUris };
}

// Where platform sign-in may send people back (lib/oauth). Declared in app.json
// as paths on the app's own address, or full URLs (https, or http on
// localhost). A new app that declares none gets /api/auth/callback, the path
// the starter app and @astrodock/auth-client use. Additive: a callback someone
// added by hand is never removed here.
const DEFAULT_CALLBACK = '/api/auth/callback';

async function syncRedirectUris(app, manifest, created) {
  if ((manifest.auth?.mode || 'platform') !== 'platform') return [];
  const declared = Array.isArray(manifest.auth?.redirectUris) ? manifest.auth.redirectUris : null;
  const wanted = declared || (created ? [DEFAULT_CALLBACK] : []);
  if (!wanted.length) return [];
  const oauth = require('./oauth');
  const origin = config.isConfigured()
    ? `${config.tlsMode === 'off' ? 'http' : 'https'}://${app.subdomain}.${config.baseDomain}`
    : null;
  const have = new Set((await oauth.listRedirectUris(app.id)).map((r) => oauth.normalizeUri(r.uri)));
  const added = [];
  for (const entry of wanted) {
    const uri = String(entry).startsWith('/') ? (origin ? origin + entry : null) : String(entry);
    if (!uri || have.has(oauth.normalizeUri(uri))) continue;
    // Reported, not thrown: by now the app exists, and a callback that cannot be
    // registered should not make the whole apply look like it failed.
    try {
      const row = await oauth.addRedirectUri(app.id, uri);
      have.add(oauth.normalizeUri(row.uri));
      added.push(row.uri);
    } catch (err) {
      added.push(`${uri} (not registered: ${err.message})`);
    }
  }
  return added;
}

module.exports = { applyManifest, nextPort };
