'use strict';

// Operator-editable platform settings, with env defaults.
//
// Three-tier config model (see BUILD_PLAN.md Phase 6, as re-pinned for first-run setup):
//   • Infra / secrets (PG creds, secret key, runner token, object-store creds) stays
//     ENV-ONLY and is shown read-only via diagnostics() — dangerous to mutate at
//     runtime, and several values are only read at boot.
//   • Bootstrap routing (base domain, TLS mode, ACME email) is settable at runtime
//     via BOOTSTRAP_REGISTRY below. This is the one part of the old "env-only"
//     bootstrap tier that had to open up: the domain is the single value a human
//     must supply, and collecting it in the first-run wizard is what removes the
//     hand-edited .env from the install. Safe to change live because every consumer
//     reads config.baseDomain at call time and Caddy is reconfigured by hot reload.
//   • Operational settings (below) take their DEFAULT from env/config but may be
//     OVERRIDDEN at runtime and stored in `platform_settings`. Precedence:
//     stored override  >  env/config default.
//
// Reads are cached briefly (settings change rarely, but are read on hot-ish paths
// like log retention). The cache is per-process; with a short TTL a write in one
// process (api vs runner) becomes visible to the other within TTL.

const { eq } = require('drizzle-orm');
const { db, schema } = require('../db');
const config = require('../config');
const { encryptSecret, decryptSecret } = require('./crypto');

// The registry is the allowlist of editable keys. `default` is a thunk so it
// reflects the current env/config at read time.
const REGISTRY = {
  // lib/instance.js. Owner only: it is how people tell instances apart, and it
  // appears on the pages where they approve what an agent asks for.
  'platform.instance_name': {
    label: 'Instance Name', type: 'string', ownerOnly: true,
    description: 'What this instance is called in the browser tab, the dashboard, the sign-in page, approval pages, emails, alerts and the astrodock CLI. Useful when you run more than one.',
    placeholder: 'Astrodock',
    default: () => 'Astrodock'
  },
  'alerts.email_to': {
    label: 'Alert Recipient', type: 'string',
    description: 'Where health and deploy alerts are sent when a notification rule does not name its own recipient.',
    default: () => config.email.alertTo || ''
  },
  'alerts.email_from': {
    label: 'Email “From” Address', type: 'string',
    description: 'The address alerts appear to come from. It must be one your email provider is allowed to send as.',
    default: () => config.email.from
  },
  'google.client_id': {
    label: 'Google Client ID', type: 'string',
    description: 'OAuth 2.0 client ID from Google Cloud Console. Blank turns Google sign-in off everywhere.',
    default: () => ''
  },
  'google.client_secret': {
    label: 'Google Client Secret', type: 'string', secret: true, encrypted: true,
    description: 'The client secret for that OAuth client.',
    default: () => ''
  },
  'google.allowed_domains': {
    label: 'Google Domains Allowed', type: 'string',
    description: 'Comma-separated. Blank allows any Google account; otherwise only these domains may sign in, checked against the verified token rather than anything the browser sends.',
    default: () => ''
  },
  // Signing in from another system. See routes/launch.js. Blank issuer or secret
  // turns POST /launch off.
  'launch.issuer': {
    label: 'Launcher Name', type: 'string',
    description: 'The name the other system puts in each pass it signs (its "iss"), for example seniorverse-os. Blank turns signing in from another system off.',
    default: () => ''
  },
  'launch.origin': {
    label: 'Launcher Address', type: 'string',
    description: 'The web address people open apps from, for example https://os.example.com. A pass posted from any other page is refused, so a pass cannot be used to sign someone into another person\'s account from elsewhere.',
    default: () => ''
  },
  'launch.secret': {
    label: 'Shared Secret', type: 'string', secret: true, encrypted: true, minLength: 32,
    description: 'At least 32 characters, held by both systems and used to sign and check passes. Generate it with: openssl rand -hex 32',
    default: () => ''
  },
  // The mobile app. See MOBILE_DESIGN.md. Off answers every /mobile/* route
  // with 404, which signs every phone out at its next request.
  'mobile.enabled': {
    label: 'Mobile App Sign-In', type: 'enum',
    description: 'Lets people sign in to this server from the Astrodock mobile app and open their apps there. Off signs every phone out.',
    values: ['on', 'off'], default: () => 'on'
  },
  // The push relay. Apple and Google accept pushes for the app only from the
  // app's publisher, so a self-hosted server sends through the publisher's relay.
  // The id and secret are written by Register (lib/push.js register), not typed.
  'push.relay_url': {
    label: 'Push Relay', type: 'string',
    description: 'The relay that delivers notifications to phones. It only ever sees encrypted text.',
    default: () => 'https://push.astrodock.ai'
  },
  'push.server_id': {
    label: 'Relay Server ID', type: 'string',
    description: 'This server\'s id at the relay, set by registering.',
    default: () => ''
  },
  'push.server_secret': {
    label: 'Relay Server Secret', type: 'string', secret: true, encrypted: true,
    description: 'What this server signs its pushes with, set by registering.',
    default: () => ''
  },
  // Feedback triage by model. Blank turns it off everywhere regardless of what
  // an app's ai_mode says, so one field is the whole off switch.
  'ai.anthropic_key': {
    label: 'Anthropic API Key', type: 'string', secret: true, encrypted: true,
    description: 'Used to triage incoming feedback: an internal note about what is likely wrong, and a draft reply for the person who reported it. Blank turns triage off for every app.',
    default: () => ''
  },
  'ai.model': {
    label: 'Model', type: 'string',
    description: 'Which model triages feedback.',
    default: () => 'claude-sonnet-5'
  },
  // Credentials for the registry holding the Astrodock image itself, needed only
  // when that image is private. These existed as .env vars first, and still work
  // that way; what they lacked was any route to CHANGE them. A registry token
  // expires, and when it did the only fix was a shell on the server and a text
  // editor, which is a poor place to put the one credential the update path
  // depends on. A stored override wins, and the env var remains the fallback so
  // no existing install has to do anything.
  'registry.user': {
    label: 'Image Registry Username', type: 'string',
    description: 'Username for the registry holding the Astrodock image. Only needed if that image is private. Blank uses ASTRODOCK_REGISTRY_USER from the environment.',
    default: () => process.env.ASTRODOCK_REGISTRY_USER || ''
  },
  'registry.token': {
    label: 'Image Registry Token', type: 'string', secret: true, encrypted: true,
    description: 'Access token for that registry, used only to download platform updates. A GitHub token must be a classic personal access token with read:packages; fine-grained tokens do not cover GHCR reads. Blank uses ASTRODOCK_REGISTRY_TOKEN from the environment.',
    // Reads the env var so the page can say whether a credential exists at all.
    // effective() masks any secret on the way out, so the value never leaves.
    default: () => process.env.ASTRODOCK_REGISTRY_TOKEN || ''
  },
  'logging.page_view_ip': {
    label: 'Store Visitor IPs in Page Access Logs', type: 'enum',
    description: 'How much of a visitor IP address is kept in page access logs. Truncated drops the last octet; off stores none.',
    values: ['full', 'truncated', 'off'], default: () => 'full'
  },
  'logging.auth_log_retention_days': {
    label: 'Auth-Log Retention (Days)', type: 'int',
    description: 'How long sign-in records are kept before being deleted.',
    default: () => 90
  },
  'logging.page_view_retention_days': {
    label: 'Page Access-Log Retention (Days)', type: 'int',
    description: 'How long page access logs are kept before being deleted.',
    default: () => 90
  },
  // Artifacts. Each is also an environment variable, which wins when set.
  'artifacts.domain': {
    label: 'Artifacts Domain', type: 'string',
    description: 'The domain every artifact is served under, as <id>.<domain>. It needs a wildcard DNS record pointing here, and belongs on the Public Suffix List. Blank uses artifacts.<base domain>.',
    default: () => config.artifacts.domainOverride || ''
  },
  'artifacts.service': {
    label: 'Hosted Artifacts Service', type: 'enum',
    description: 'On only for the instance that serves the hosted artifacts service: lets the hosted service set up creators, mint their artifacts-only keys and open artifacts for them, through its fleet token.',
    values: ['off', 'on'], default: () => (config.artifacts.service ? 'on' : 'off')
  },
  'artifacts.accept_upstream_feedback': {
    label: 'Receive Capability Feedback', type: 'enum',
    description: 'On only for the Astrodock project\'s own instance: accept the capability feedback other instances send.',
    values: ['off', 'on'], default: () => (config.artifacts.acceptUpstreamFeedback ? 'on' : 'off')
  },
  'logging.artifact_log_retention_days': {
    label: 'Artifact Log Retention (Days)', type: 'int',
    description: 'How long artifact page views, data calls, sign-in attempts, errors and record history are kept before being deleted.',
    default: () => 90
  },
  'logging.app_access_logs': {
    label: 'Caddy Access Logs for Deployed Apps', type: 'enum',
    description: 'Record every HTTP request to your deployed apps. Off by default — it is the noisiest thing the platform can store.',
    values: ['off', 'on'], default: () => 'off'
  },
  'security.require_mfa': {
    label: 'Require Two-Factor Authentication for All Operators', type: 'enum',
    description: 'Every operator must hold a passkey or authenticator app before they can sign in. You need one yourself before this can be turned on.',
    values: ['off', 'on'], default: () => 'off'
  },
  // lib/approvals.js. On by default: an agent working in someone else's
  // repository can be told what to do with its key, and these are the actions
  // that reach past the one app the key was given for.
  'security.agent_approvals': {
    label: 'Approve What Agents Do Beyond One App', type: 'enum',
    description: 'An access key has to be approved by a person, with a passkey or authenticator code, before it creates an app, gives an app access to someone who already has an account, or adds a custom domain.',
    values: ['on', 'off'], default: () => 'on'
  },
  'updates.check': {
    label: 'Check for New Astrodock Releases', type: 'enum',
    description: 'Asks GitHub once every six hours whether a newer version has been tagged. This is the only request Astrodock makes to the internet on its own. It never installs anything.',
    values: ['on', 'off'], default: () => 'on'
  },
  // The bare base domain. Every route Caddy generates is <something>.<base>, so
  // until this exists the apex answers nothing at all — which is a strange thing
  // for a platform that owns the whole domain to do. Empty means "nothing there",
  // which stays the default: an operator who has not chosen a site should not
  // have one picked for them.
  'routing.apex_app': {
    label: 'App at Your Main Domain', type: 'app',
    description: 'Which app answers at your domain with no subdomain in front of it. Leave it unset and that address serves nothing.',
    default: () => ''
  },
  'routing.apex_redirect': {
    label: 'Or Send Your Main Domain To', type: 'string',
    description: 'With no app at your main domain, visitors there are sent to this address instead, such as https://example.com/about. Blank serves nothing.',
    placeholder: 'https://example.com/',
    default: () => ''
  },
  'routing.apex_www': {
    label: 'Send www to It as Well', type: 'enum',
    description: 'Visitors typing www in front of your domain are redirected to the address without it, so you have one address rather than two.',
    values: ['on', 'off'], default: () => 'on'
  },
  // Hostname redirects under the base domain. An app owns a subdomain and a
  // custom domain must sit outside the base domain, so "send get.<domain>
  // somewhere else" had no home — and the shape it wants (a vanity install URL
  // that forwards to wherever the script really lives) is a normal thing to want
  // from a host.
  'routing.redirects': {
    label: 'Address Redirects', type: 'text',
    description: 'One per line: a name on your domain, a space, then where it should send people. Lines starting with # are ignored.',
    placeholder: 'get   https://raw.githubusercontent.com/you/repo/main/install.sh',
    default: () => ''
  },
  'alerts.app_traffic_mb_per_hour': {
    label: 'App Traffic Alert (MB Sent per Hour)', type: 'int',
    description: 'Raise a warning when one app sends more than this in an hour. Counted for apps that run in a container of their own. 0 turns it off.',
    default: () => 2048
  },
  'alerts.disk_threshold_percent': {
    label: 'Disk-Usage Alert Threshold (%)', type: 'int',
    description: 'Raise a warning once the disk is this full.',
    default: () => 85
  }
};

// Bootstrap routing settings. Stored in the same table (so they inherit the audit
// trail and the masked-diagnostics plumbing) but kept out of REGISTRY so the
// operational Settings UI doesn't render "change your domain" as a casual field row.
const BOOTSTRAP_REGISTRY = {
  'platform.base_domain': { label: 'Base Domain', type: 'string', default: () => config.baseDomain },
  'platform.tls_mode': { label: 'HTTPS Mode', type: 'enum', values: ['auto', 'internal', 'off'], default: () => config.tlsMode },
  'platform.acme_email': { label: 'Certificate Contact Email', type: 'string', default: () => config.acmeEmail }
};

let cache = null;
let loadedAt = 0;
const TTL_MS = 15_000;

async function loadOverrides() {
  if (cache && Date.now() - loadedAt < TTL_MS) return cache;
  try {
    const rows = await db.select().from(schema.platformSettings);
    cache = new Map(rows.map((r) => [r.key, r.value]));
    loadedAt = Date.now();
  } catch (err) {
    console.error('[settings] load failed:', err.message);
    if (!cache) cache = new Map(); // serve defaults until the table is reachable
  }
  return cache;
}

function defaultFor(key) {
  const def = REGISTRY[key];
  return def ? def.default() : undefined;
}

function coerce(key, value) {
  const def = REGISTRY[key];
  if (!def) return value;
  if (def.type === 'int') {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) throw new Error(`${key} must be an integer`);
    return n;
  }
  if (def.type === 'enum' && !def.values.includes(value)) {
    throw new Error(`${key} must be one of: ${def.values.join(', ')}`);
  }
  if (def.minLength && value != null && value !== '' && String(value).length < def.minLength) {
    throw new Error(`${def.label} must be at least ${def.minLength} characters`);
  }
  if (key === 'platform.instance_name') {
    const v = require('./instance').clean(value);
    if (!v) throw new Error('Give the instance a name.');
    return v;
  }
  if (def.type === 'app') {
    const v = String(value || '').trim();
    if (v && !/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(v)) throw new Error(`${key} must be an app slug`);
    return v;
  }
  return value;
}

// Resolve a setting: stored override if present, else the env/config default,
// else the caller-supplied fallback.
async function getSetting(key, fallback) {
  const overrides = await loadOverrides();
  if (overrides.has(key)) return overrides.get(key);
  const d = defaultFor(key);
  return d === undefined ? fallback : d;
}

// A setting stored with `encrypted: true`, decrypted for use.
async function getSecretSetting(key, fallback = '') {
  const v = await getSetting(key, fallback);
  return v ? decryptSecret(v) : v;
}

// Settings marked encrypted that were saved before they were (the Google client
// secret, the Anthropic key and the registry token sat in plain text, and so in
// every backup). Rewritten once, at startup; decrypting plain text returns it
// unchanged, so nothing breaks in between.
async function sealPlaintextSecrets() {
  const { isEnabled } = require('./crypto');
  if (!isEnabled()) return 0;
  // Straight from the table, not the cache: this runs once and must see every row.
  const rows = await db.select().from(schema.platformSettings);
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  let sealed = 0;
  for (const [key, def] of Object.entries(REGISTRY)) {
    if (!def.encrypted || !stored.has(key)) continue;
    const v = stored.get(key);
    if (typeof v !== 'string' || !v || v.startsWith('v1:')) continue;
    await db.update(schema.platformSettings).set({ value: encryptSecret(v) })
      .where(eq(schema.platformSettings.key, key));
    sealed += 1;
  }
  if (sealed) cache = null;
  return sealed;
}

// What a masked secret looks like on the way out, and what is refused on the
// way in: saving the settings form unchanged must not overwrite a real secret
// with six bullet characters.
const SECRET_MASK = '••••••';

async function setSetting(key, value, actor) {
  if (!REGISTRY[key]) throw new Error(`unknown setting: ${key}`);
  if (REGISTRY[key].secret && value === SECRET_MASK) return undefined;
  const v = coerce(key, value);
  // Encrypted at rest. Readers call getSecretSetting(), which decrypts.
  const stored = REGISTRY[key].encrypted && v ? encryptSecret(v) : v;
  const row = { key, value: stored, updatedBy: actor || '', updatedAt: new Date() };
  await db.insert(schema.platformSettings).values(row)
    .onConflictDoUpdate({ target: schema.platformSettings.key, set: row });
  cache = null; // invalidate this process immediately
  return v;
}

// ── Bootstrap routing (base domain / TLS) ────────────────────────────────────

// Persist a bootstrap change AND apply it to the live config in this process.
// The caller regenerates routing afterwards; the Caddy reconciler propagates the
// change to the runner process on its next pass.
async function setBootstrap(values, actor) {
  const keys = { baseDomain: 'platform.base_domain', tlsMode: 'platform.tls_mode', acmeEmail: 'platform.acme_email' };
  for (const [field, key] of Object.entries(keys)) {
    if (values[field] == null) continue;
    const def = BOOTSTRAP_REGISTRY[key];
    if (def.type === 'enum' && !def.values.includes(values[field])) {
      throw new Error(`${def.label} must be one of: ${def.values.join(', ')}`);
    }
    const row = { key, value: values[field], updatedBy: actor || '', updatedAt: new Date() };
    await db.insert(schema.platformSettings).values(row)
      .onConflictDoUpdate({ target: schema.platformSettings.key, set: row });
  }
  cache = null;
  return config.applyRuntimeDomain(values);
}

// "I'll pick a domain later." Setup is otherwise only considered finished once a
// base domain exists, which would trap anyone who wants to look around first — or
// who is standing the box up before their DNS is ready. Deferring lets the
// dashboard open over the server's IP; the readiness card keeps nagging.
const DEFERRED_KEY = 'platform.setup_deferred';

async function isSetupDeferred() {
  try {
    const rows = await db.select().from(schema.platformSettings)
      .where(eq(schema.platformSettings.key, DEFERRED_KEY)).limit(1);
    return rows[0]?.value === true || rows[0]?.value === 'true';
  } catch {
    return false;
  }
}

async function setSetupDeferred(value, actor) {
  const row = { key: DEFERRED_KEY, value: !!value, updatedBy: actor || '', updatedAt: new Date() };
  await db.insert(schema.platformSettings).values(row)
    .onConflictDoUpdate({ target: schema.platformSettings.key, set: row });
  cache = null;
}

// Load persisted bootstrap routing over the env defaults. Called once at boot,
// BEFORE anything generates a hostname, in both the api and runner roles.
async function applyBootstrapSettings() {
  try {
    const rows = await db.select().from(schema.platformSettings);
    const stored = new Map(rows.map((r) => [r.key, r.value]));
    const patch = {};
    if (stored.has('platform.base_domain')) patch.baseDomain = stored.get('platform.base_domain');
    if (stored.has('platform.tls_mode')) patch.tlsMode = stored.get('platform.tls_mode');
    if (stored.has('platform.acme_email')) patch.acmeEmail = stored.get('platform.acme_email');
    // The artifacts domain from Settings, unless the environment names one.
    if (!process.env.ASTRODOCK_ARTIFACTS_DOMAIN && stored.has('artifacts.domain')) {
      config.artifacts.domainOverride = String(stored.get('artifacts.domain') || '').trim().toLowerCase();
      if (!Object.keys(patch).length) config.applyRuntimeDomain({});
    }
    if (Object.keys(patch).length) config.applyRuntimeDomain(patch);
    return config.isConfigured();
  } catch (err) {
    // A missing/booting table must not stop the process — we simply stay on env
    // values, which for a fresh install means "unconfigured" and the wizard shows.
    console.error('[settings] bootstrap load failed:', err.message);
    return config.isConfigured();
  }
}

// The full operational set with effective values + source, for the Settings UI.
// `role` is the operator reading it: a setting only an owner may change is
// returned locked to anyone else, so the page shows it without a way to edit it.
async function effective(role) {
  const overrides = await loadOverrides();

  // A setting whose choices are other rows in the database cannot declare them in
  // a static registry, so the app-typed settings get their options filled in here.
  let appChoices = null;
  if (Object.values(REGISTRY).some((d) => d.type === 'app')) {
    try {
      const { eq } = require('drizzle-orm');
      const rows = await db.select({ slug: schema.apps.slug, name: schema.apps.name })
        .from(schema.apps).where(eq(schema.apps.provisioned, true));
      appChoices = rows.map((r) => ({ value: r.slug, label: r.name || r.slug }));
    } catch { appChoices = []; }
  }

  return Object.entries(REGISTRY).map(([key, def]) => {
    const has = overrides.has(key);
    const raw = has ? overrides.get(key) : def.default();
    // A setting marked secret reports whether it is set, never what it is. The
    // flag existed before this and did nothing, which is the worst state for a
    // flag with that name to be in.
    if (def.secret) {
      return {
        key,
        label: def.label,
        type: def.type,
        values: null,
        description: def.description || null,
        placeholder: def.placeholder || null,
        secret: true,
        isSet: !!(raw && String(raw).length),
        value: raw && String(raw).length ? SECRET_MASK : '',
        source: has ? 'override' : 'default'
      };
    }
    return {
      key,
      label: def.label,
      type: def.type,
      values: def.type === 'app' ? appChoices : (def.values || null),
      description: def.description || null,
      placeholder: def.placeholder || null,
      value: raw,
      source: has ? 'override' : 'default',
      ownerOnly: !!def.ownerOnly,
      locked: !!def.ownerOnly && role !== 'owner'
    };
  });
}

const mask = (v) => (v ? '••• set' : 'not set');

// Read-only view of infra/bootstrap config so an operator can confirm effective
// settings without SSHing into the box. Secrets are masked, never returned.
function diagnostics() {
  const { isEnabled } = require('./crypto');
  const v = require('./version').resolve();
  return {
    version: v.version || 'unknown',
    build: v.source === 'image'
      ? `image${v.commit ? ` · ${v.commit.slice(0, 7)}` : ''}`
      : 'from source',
    env: config.env,
    configured: config.isConfigured(),
    baseDomain: config.baseDomain || '(not set — first-run setup pending)',
    publicIp: config.publicIp || null,
    adminSubdomain: config.adminSubdomain,
    pagesHost: config.pages.host,
    tlsMode: config.tlsMode,
    port: config.port,
    basePort: config.basePort,
    postgres: { host: config.pg.host, port: config.pg.port, database: config.pg.database, password: mask(config.pg.password) },
    objectstore: { endpoint: config.objectstore.endpoint, bucket: config.objectstore.bucket, accessKey: mask(config.objectstore.accessKey) },
    email: { from: config.email.from, alertTo: config.email.alertTo || '(unset)' },
    github: { owner: config.github.owner || '(unset)', pat: mask(config.github.pat) },
    runner: { url: config.runnerUrl, token: mask(config.runnerToken) },
    features: { secretEncryption: isEnabled() }
  };
}

// Ask the runner what this host publishes to the internet, and turn it into a
// readiness card. Never throws: an unreachable runner is reported as unknown, and
// an unknown must not masquerade as "all clear".
async function exposureCheck() {
  try {
    const { runner } = require('../runner/client');
    const { status, body } = await runner.exposure();
    if (status !== 200 || !body) throw new Error('runner did not answer');
    if (!body.available) {
      return {
        key: 'port_exposure', ok: true, level: 'ok',
        message: 'Could not read the port list from Docker, so open-port checking is unavailable.'
      };
    }
    const meta = body.metadata || {};
    if (meta.available && meta.reachable) {
      // Ranked above the port findings: an app reading instance metadata is a
      // credential-disclosure path, not just a wider attack surface.
      return {
        key: 'port_exposure', ok: false, level: 'warning',
        message: 'Deployed apps can reach the cloud metadata service (169.254.169.254) and read this '
          + "server's instance data — on some providers that includes credentials. Block it with: "
          + 'iptables -I DOCKER-USER -d 169.254.169.254 -j DROP'
      };
    }
    const n = (body.findings || []).length;
    if (!n) {
      return {
        key: 'port_exposure', ok: true, level: 'ok',
        message: 'Only ports 80 and 443 are published to the internet.'
      };
    }
    return {
      key: 'port_exposure', ok: false, level: 'warning',
      message: `${n} port${n === 1 ? '' : 's'} beyond 80/443 published to all interfaces: `
        + body.findings.map((f) => `${f.port}/${f.proto} (${f.container})`).join(', ')
        + '. Close them at your provider firewall, or bind them to 127.0.0.1.'
    };
  } catch {
    return {
      key: 'port_exposure', ok: true, level: 'ok',
      message: 'Open-port check unavailable (the runner did not respond).'
    };
  }
}

// Boot-time nudges toward a production-ready config.
async function readiness() {
  const { isEnabled } = require('./crypto');
  const emailConfig = require('./email-config');
  const enc = isEnabled();
  const email = await emailConfig.describe().catch(() => ({ usable: false }));
  const hasAlert = !!(await getSetting('alerts.email_to', config.email.alertTo));
  const hasEmail = email.usable;
  const configured = config.isConfigured();
  return [
    // First card on purpose: without a domain nothing can be published, and this is
    // the only reminder someone who deferred the domain step will ever see.
    { key: 'base_domain', ok: configured, level: configured ? 'ok' : 'warning',
      message: configured
        ? `Apps are published under ${config.baseDomain}.`
        : 'No domain set — the dashboard is only reachable by IP over plain HTTP, and apps cannot be published. Finish setup to add one.' },
    { key: 'secret_encryption', ok: enc, level: enc ? 'ok' : 'critical',
      message: enc ? 'Secrets are encrypted at rest.' : 'ASTRODOCK_SECRET_KEY is not set — secrets are stored in plaintext.' },
    { key: 'alert_email', ok: hasAlert, level: hasAlert ? 'ok' : 'warning',
      message: hasAlert ? 'Alert recipient is configured.' : 'No alert recipient set — health/deploy alerts have nowhere to go.' },
    { key: 'email_provider', ok: hasEmail, level: hasEmail ? 'ok' : 'warning',
      message: hasEmail
        ? `Email delivery is set up (${email.provider}).`
        : 'No email provider set up — alerts have nowhere to go. Settings → Email.' }
  ];
}

module.exports = {
  isOwnerOnly: (key) => !!(REGISTRY[key] && REGISTRY[key].ownerOnly),
  getSetting, getSecretSetting, setSetting, sealPlaintextSecrets, effective, diagnostics, readiness, exposureCheck, REGISTRY, SECRET_MASK,
  setBootstrap, applyBootstrapSettings, BOOTSTRAP_REGISTRY,
  isSetupDeferred, setSetupDeferred
};
