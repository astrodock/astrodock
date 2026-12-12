'use strict';

const { sql } = require('drizzle-orm');
const {
  pgTable, uuid, text, integer, bigint, boolean, jsonb, timestamp, uniqueIndex, index, primaryKey
} = require('drizzle-orm/pg-core');

// ── users ──────────────────────────────────────────────────────────────────
const users = pgTable('users', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  email: text('email').notNull(),
  name: text('name').notNull(),
  // Nullable: an account may authenticate by passkey alone. The
  // always-one-primary-factor invariant is enforced in lib/auth-factors.
  passwordHash: text('password_hash'),
  isActive: boolean('is_active').notNull().default(true),
  isAdmin: boolean('is_admin').notNull().default(false), // legacy; operatorRole is authoritative
  // null = not an operator (a pure end user). owner | admin | operator | viewer.
  operatorRole: text('operator_role'),
  totpSecret: text('totp_secret'),
  totpConfirmedAt: timestamp('totp_confirmed_at', { withTimezone: true }),
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  passwordless: boolean('passwordless').notNull().default(false),
  // Google's stable subject id. Linked on first Google sign-in and matched on
  // afterwards, because an email address can change hands and `sub` cannot.
  googleSub: text('google_sub'),
  googleEmail: text('google_email'),
  googleLinkedAt: timestamp('google_linked_at', { withTimezone: true }),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  appAccess: jsonb('app_access').notNull().default(sql`'[]'::jsonb`), // string[] of app slugs
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  emailUniq: uniqueIndex('users_email_uniq').on(t.email),
  // One Google identity maps to at most one account.
  googleSubUniq: uniqueIndex('users_google_sub_uniq').on(t.googleSub)
}));

// ── apps ───────────────────────────────────────────────────────────────────
const apps = pgTable('apps', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  // Whether a Google sign-in by someone with no account here creates one, for
  // THIS app only. Off by default: self-service signup is the app owner's
  // decision, not a platform-wide one, and an operator account is never created
  // this way whatever an app says.
  allowGoogleSignup: boolean('allow_google_signup').notNull().default(false),
  // Appearance of the hosted sign-in page. Not a security boundary — the page is
  // still served by the platform, on the platform's origin.
  brandColor: text('brand_color').notNull().default(''),
  logoUrl: text('logo_url').notNull().default(''),
  subdomain: text('subdomain').notNull(),
  port: integer('port').notNull(),

  // runtime
  runtimeType: text('runtime_type').notNull().default('node'), // node | docker
  buildCommand: text('build_command').notNull().default('npm run build'),
  dockerfile: text('dockerfile').notNull().default('Dockerfile'),
  // false => a static site: unknown paths get a real 404, not the homepage
  spa: boolean('spa').notNull().default(true),

  // source
  branch: text('branch').notNull().default('main'),
  repoPath: text('repo_path').notNull().default(''),
  githubRepo: text('github_repo').notNull().default(''),
  webhookId: bigint('webhook_id', { mode: 'number' }),
  webhookSecret: text('webhook_secret').notNull().default(''),

  // resource modes
  authMode: text('auth_mode').notNull().default('platform'),       // platform | public
  // Where the app's own sign-in starts; /launch sends people here.
  authLoginPath: text('auth_login_path').notNull().default('/api/login'),
  databaseMode: text('database_mode').notNull().default('none'),   // internal | external | none
  storageMode: text('storage_mode').notNull().default('none'),     // internal | external | none

  // platform-generated secrets (never operator-edited)
  appSecret: text('app_secret').notNull(),
  appJwtSecret: text('app_jwt_secret').notNull(),

  // internal-DB provisioning state
  dbName: text('db_name'),
  dbUser: text('db_user'),
  dbPassword: text('db_password'),

  // internal-storage provisioning state. With scoped per-app keys: own bucket +
  // dedicated key. Without (fallback): shared bucket + prefix, keys stay null.
  storagePrefix: text('storage_prefix'),
  storageBucket: text('storage_bucket'),
  storageAccessKey: text('storage_access_key'),
  storageSecretKey: text('storage_secret_key'),

  provisioned: boolean('provisioned').notNull().default(false),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // From the app.json `feedback` block: { enabled, widget, anonymous, snapshot,
  // categories[], ai_mode, webhook }. See lib/feedback.js configFor().
  feedbackConfig: jsonb('feedback_config').notNull().default(sql`'{}'::jsonb`),
  // pm2 | container. What the last successful deploy ran this Node app under, so
  // routing follows what is running. Docker apps ignore it.
  nodeIsolation: text('node_isolation').notNull().default('pm2'),
  // Per-app caps for a containerised app. Null takes the platform default.
  memoryMb: integer('memory_mb'),
  cpuMillis: integer('cpu_millis'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  slugUniq: uniqueIndex('apps_slug_uniq').on(t.slug),
  subdomainUniq: uniqueIndex('apps_subdomain_uniq').on(t.subdomain)
}));

// ── app_env_vars ─────────────────────────────────────────────────────────────
// Holds both app-declared vars (from app.json env[]) and external-mode reserved
// vars that need an operator value (ASTRODOCK_DATABASE_URL / ASTRODOCK_STORAGE_*).
const appEnvVars = pgTable('app_env_vars', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  value: text('value'),                                   // null = unset
  isSecret: boolean('is_secret').notNull().default(false),
  isRequired: boolean('is_required').notNull().default(false),
  defaultValue: text('default_value'),
  description: text('description').notNull().default(''),
  kind: text('kind').notNull().default('declared'),       // declared | reserved
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  appKeyUniq: uniqueIndex('app_env_vars_app_key_uniq').on(t.appId, t.key)
}));

// ── deployments ──────────────────────────────────────────────────────────────
const deployments = pgTable('deployments', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  appSlug: text('app_slug').notNull(),
  status: text('status').notNull().default('pending'), // pending|cloning|building|deploying|success|failed
  trigger: text('trigger').notNull().default('manual'), // webhook|manual|cli
  commitHash: text('commit_hash').notNull().default(''),
  commitMessage: text('commit_message').notNull().default(''),
  log: text('log').notNull().default(''),
  error: text('error').notNull().default(''),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  appSlugIdx: index('deployments_app_slug_idx').on(t.appSlug),
  createdAtIdx: index('deployments_created_at_idx').on(t.createdAt)
}));

// ── user_invites ─────────────────────────────────────────────────────────────
// An invited account exists with no credential and no app access. Redemption is
// what grants the access, so the invite is the gate rather than is_active —
// a disabled account is refused by Google sign-in before it can be linked.
const userInvites = pgTable('user_invites', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  // sha256 of the token; the token is returned once and never stored.
  tokenHash: text('token_hash').notNull(),
  invitedByName: text('invited_by_name').notNull().default(''),
  redirectTo: text('redirect_to').notNull().default(''),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  tokenUniq: uniqueIndex('user_invites_token_uniq').on(t.tokenHash),
  userIdx: index('user_invites_user').on(t.userId)
}));

// ── email_changes ────────────────────────────────────────────────────────────
// A self-service address change, pending proof that the person controls the new
// address. An operator change needs no row: it applies immediately.
const emailChanges = pgTable('email_changes', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  newEmail: text('new_email').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  tokenUniq: uniqueIndex('email_changes_token_uniq').on(t.tokenHash),
  userIdx: index('email_changes_open').on(t.userId)
}));

// ── auth_logs ────────────────────────────────────────────────────────────────
const authLogs = pgTable('auth_logs', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  email: text('email').notNull(),
  appId: text('app_id').notNull(),
  result: text('result').notNull(),
  ip: text('ip').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  createdAtIdx: index('auth_logs_created_at_idx').on(t.createdAt)
}));

// ── api_tokens ───────────────────────────────────────────────────────────────
const apiTokens = pgTable('api_tokens', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  scopes: jsonb('scopes').notNull().default(sql`'[]'::jsonb`),
  appScope: jsonb('app_scope').notNull().default(sql`'[]'::jsonb`), // slug list; [] = all apps
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  // The human at the root of the delegation chain — inherited by keys a key mints,
  // so every action can name who authorised it.
  authorizedByUserId: uuid('authorized_by_user_id'),
  createdByTokenId: uuid('created_by_token_id'),
  // New apps this key may still create without a person's approval (lib/approvals).
  appAllowance: integer('app_allowance').notNull().default(0),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  tokenHashUniq: uniqueIndex('api_tokens_hash_uniq').on(t.tokenHash)
}));

// ── auth factors ───────────────────────────────────────────────────────────
const webauthnCredentials = pgTable('webauthn_credentials', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull(),
  credentialId: text('credential_id').notNull(),
  publicKey: text('public_key').notNull(),
  signCount: bigint('sign_count', { mode: 'number' }).notNull().default(0),
  transports: jsonb('transports').notNull().default(sql`'[]'::jsonb`),
  label: text('label').notNull().default(''),
  // Recorded because WebAuthn credentials are bound to the RP ID that created
  // them: changing the base domain invalidates them, and we want to say which.
  rpId: text('rp_id').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true })
}, (t) => ({
  credIdUniq: uniqueIndex('webauthn_credential_id_uniq').on(t.credentialId),
  userIdx: index('webauthn_user_idx').on(t.userId)
}));

const recoveryCodes = pgTable('recovery_codes', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull(),
  codeHash: text('code_hash').notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ userIdx: index('recovery_codes_user_idx').on(t.userId) }));

const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull(),
  userAgent: text('user_agent').notNull().default(''),
  ip: text('ip').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // Independent of session age: step-up actions require a RECENT factor check.
  reauthAt: timestamp('reauth_at', { withTimezone: true }),
  // null for an ordinary session; 'welcome' for one opened by an owner's
  // welcome link, which can only set up sign-in (lib/sessions).
  purpose: text('purpose')
}, (t) => ({ userIdx: index('sessions_user_idx').on(t.userId) }));

// ── hosted login ───────────────────────────────────────────────────────────
const authorizationCodes = pgTable('authorization_codes', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  codeHash: text('code_hash').notNull(),
  appId: uuid('app_id').notNull(),
  userId: uuid('user_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ codeUniq: uniqueIndex('authorization_codes_hash_uniq').on(t.codeHash) }));

// Single-use record of each launch pass redeemed at POST /launch.
const launchPasses = pgTable('launch_passes', {
  jtiHash: text('jti_hash').primaryKey(),
  issuer: text('issuer').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ expiresIdx: index('launch_passes_expires_idx').on(t.expiresAt) }));

// ── mobile app ─────────────────────────────────────────────────────────────
// See MOBILE_DESIGN.md and the 0018_mobile migration.
const mobileDevices = pgTable('mobile_devices', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull().default(''),
  platform: text('platform').notNull(),                  // ios | android
  appVersion: text('app_version').notNull().default(''),
  tokenHash: text('token_hash').notNull(),
  // The relay's handle, never the raw APNs/FCM token.
  pushHandle: text('push_handle'),
  pushPublicKey: text('push_public_key'),                // X25519, 32 bytes, base64
  pushEnvironment: text('push_environment'),             // sandbox | production
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true })
}, (t) => ({
  tokenUniq: uniqueIndex('mobile_devices_token_uniq').on(t.tokenHash),
  userIdx: index('mobile_devices_user_idx').on(t.userId)
}));

const mobileCodes = pgTable('mobile_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeChallenge: text('code_challenge').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ expiresIdx: index('mobile_codes_expires_idx').on(t.expiresAt) }));

const mobileTickets = pgTable('mobile_tickets', {
  ticketHash: text('ticket_hash').primaryKey(),
  deviceId: uuid('device_id').notNull().references(() => mobileDevices.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  path: text('path'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ expiresIdx: index('mobile_tickets_expires_idx').on(t.expiresAt) }));

// The inbox. app_id null = a platform notice (an operator alert).
const userNotifications = pgTable('user_notifications', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  appId: uuid('app_id').references(() => apps.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  body: text('body').notNull().default(''),
  path: text('path'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp('read_at', { withTimezone: true })
}, (t) => ({
  userIdx: index('user_notifications_user_idx').on(t.userId, t.createdAt),
  createdIdx: index('user_notifications_created_idx').on(t.createdAt)
}));

const appRedirectUris = pgTable('app_redirect_uris', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  appId: uuid('app_id').notNull(),
  uri: text('uri').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ uniq: uniqueIndex('app_redirect_uris_uniq').on(t.appId, t.uri) }));

// Persisted per-app health (so alerting state survives a control-plane restart).
const appHealth = pgTable('app_health', {
  slug: text('slug').primaryKey(),
  status: text('status').notNull().default('unknown'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  downSince: timestamp('down_since', { withTimezone: true }),
  alertSent: boolean('alert_sent').notNull().default(false),
  lastCheck: timestamp('last_check', { withTimezone: true }),
  responseTime: integer('response_time'),
  proc: jsonb('proc'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

// ── pages (lightweight hosted documents / mini-sites) ──────────────────────────
const pages = pgTable('pages', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  pageId: text('page_id').notNull(),          // 12-char public handle in the URL
  title: text('title').notNull().default(''),
  entryFile: text('entry_file').notNull().default('index.html'),
  accessMode: text('access_mode').notNull().default('public'), // public | passkey | platform
  passkey: text('passkey'),                   // encrypted at rest; null unless passkey mode
  allowlist: jsonb('allowlist').notNull().default(sql`'[]'::jsonb`), // emails; [] = any active user (platform mode)
  dataMode: text('data_mode').notNull().default('none'),       // none | shared | per-user
  isActive: boolean('is_active').notNull().default(true),
  views: integer('views').notNull().default(0),
  lastViewedAt: timestamp('last_viewed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  pageIdUniq: uniqueIndex('pages_page_id_uniq').on(t.pageId)
}));

const pageFiles = pgTable('page_files', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  pageId: uuid('page_id').notNull().references(() => pages.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),               // relative path, e.g. "index.html" or "img/logo.png"
  size: integer('size').notNull().default(0),
  contentType: text('content_type').notNull().default('application/octet-stream'),
  storageKey: text('storage_key').notNull(),  // object-store key
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  pageNameUniq: uniqueIndex('page_files_page_name_uniq').on(t.pageId, t.name)
}));

// ── events ─────────────────────────────────────────────────────────────────
// Unified audit + system-event log; also the source feed for notifications.
const events = pgTable('events', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  category: text('category').notNull(),                  // health|deploy|pages|auth|audit|system
  type: text('type').notNull(),                          // e.g. app.down, deploy.failed, settings.update
  severity: text('severity').notNull().default('info'),  // info|warning|critical
  actorType: text('actor_type').notNull().default('system'), // admin|token|user|system
  actor: text('actor').notNull().default('system'),      // admin email / token name / 'system'
  targetType: text('target_type').notNull().default(''), // app|user|token|page|setting
  targetId: text('target_id').notNull().default(''),
  appSlug: text('app_slug').notNull().default(''),
  ip: text('ip').notNull().default(''),
  message: text('message').notNull().default(''),
  meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`)
}, (t) => ({
  createdAtIdx: index('events_created_at_idx').on(t.createdAt),
  categoryIdx: index('events_category_idx').on(t.category),
  appSlugIdx: index('events_app_slug_idx').on(t.appSlug)
}));

// ── platform_settings ────────────────────────────────────────────────────────
// Operator-editable operational overrides (env/config supplies the defaults).
const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value'),                                 // scalar or object; interpreted per the settings registry
  updatedBy: text('updated_by').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

// ── notification_rules ───────────────────────────────────────────────────────
// "When an event matches THIS, send it THERE." Empty categories/appScope = all.
const notificationRules = pgTable('notification_rules', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  name: text('name').notNull().default(''),
  enabled: boolean('enabled').notNull().default(true),
  channel: text('channel').notNull(),                    // email | webhook | push
  target: jsonb('target').notNull().default(sql`'{}'::jsonb`), // email: {to}; webhook: {url, format}; push: {users}
  categories: jsonb('categories').notNull().default(sql`'[]'::jsonb`),
  minSeverity: text('min_severity').notNull().default('info'),
  appScope: jsonb('app_scope').notNull().default(sql`'[]'::jsonb`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

// ── notification_deliveries ──────────────────────────────────────────────────
// Append-only send log; also the dedup/rate-limit source.
const notificationDeliveries = pgTable('notification_deliveries', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  eventId: uuid('event_id'),
  ruleId: uuid('rule_id'),
  channel: text('channel').notNull(),
  target: text('target').notNull().default(''),
  status: text('status').notNull(),                      // sent | failed | suppressed | skipped
  error: text('error').notNull().default(''),
  dedupeKey: text('dedupe_key').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  dedupeIdx: index('notif_deliveries_dedupe_idx').on(t.dedupeKey, t.createdAt),
  createdAtIdx: index('notif_deliveries_created_at_idx').on(t.createdAt)
}));

// One small JSON blob per page (shared) or per page+user (per-user). Size-capped.
const pageData = pgTable('page_data', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  pageId: uuid('page_id').notNull().references(() => pages.id, { onDelete: 'cascade' }),
  userId: uuid('user_id'),                    // null = shared blob; else the platform user
  data: jsonb('data').notNull().default(sql`'{}'::jsonb`),
  version: integer('version').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});
// Uniqueness (one shared blob per page; one per-user blob per page+user) is enforced
// by partial indexes in the 0004_pages migration — NULL user_id needs special handling.

// ── page_views ───────────────────────────────────────────────────────────────
// Per-request access log for Pages (the aggregate `pages.views` counter stays for
// cheap display). IP storage honors the logging.page_view_ip setting.
const pageViews = pgTable('page_views', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  pageId: uuid('page_id').notNull().references(() => pages.id, { onDelete: 'cascade' }),
  path: text('path').notNull().default(''),
  ip: text('ip').notNull().default(''),
  userAgent: text('user_agent').notNull().default(''),
  referrer: text('referrer').notNull().default(''),
  userId: uuid('user_id'),
  status: integer('status').notNull().default(200),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  pageIdx: index('page_views_page_idx').on(t.pageId, t.createdAt),
  createdAtIdx: index('page_views_created_at_idx').on(t.createdAt)
}));

// ── backups ──────────────────────────────────────────────────────────────────
const backups = pgTable('backups', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  kind: text('kind').notNull().default('postgres'),
  status: text('status').notNull(),                      // success | failed
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  path: text('path').notNull().default(''),
  trigger: text('trigger').notNull().default('scheduled'), // scheduled | manual
  error: text('error').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  createdAtIdx: index('backups_created_at_idx').on(t.createdAt)
}));

// ── custom_domains ───────────────────────────────────────────────────────────
// Operator-owned external hostnames pointed at an app (in addition to its
// <subdomain>.<base-domain>). Verified by a TXT challenge; served via Caddy
// on-demand TLS once active.
const customDomains = pgTable('custom_domains', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  hostname: text('hostname').notNull(),
  status: text('status').notNull().default('pending'),   // pending | active | failed
  verificationToken: text('verification_token').notNull(),
  isPrimary: boolean('is_primary').notNull().default(false),
  redirectToCanonical: boolean('redirect_to_canonical').notNull().default(false),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  hostnameUniq: uniqueIndex('custom_domains_hostname_uniq').on(t.hostname),
  appIdx: index('custom_domains_app_idx').on(t.appId)
}));

// ── feedback ───────────────────────────────────────────────────────────────
// What an app's users said, and the work it turns into. Separate on purpose:
// feedback always ends in a reply to a person, a work item never has one
// waiting on it directly. See FEEDBACK_DESIGN.md.
const feedback = pgTable('feedback', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),                            // F-1 upward, per app
  submittedBy: uuid('submitted_by').references(() => users.id, { onDelete: 'set null' }),
  submitterEmail: text('submitter_email').notNull().default(''),
  category: text('category').notNull().default('other'),
  title: text('title').notNull().default(''),
  body: text('body').notNull().default(''),
  // new | under_review | planned | in_progress | shipped | answered | declined
  status: text('status').notNull().default('new'),
  context: jsonb('context').notNull().default(sql`'{}'::jsonb`),
  snapshotKey: text('snapshot_key').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  answeredAt: timestamp('answered_at', { withTimezone: true })
}, (t) => ({
  appKeyUniq: uniqueIndex('feedback_app_key_uniq').on(t.appId, t.key),
  appStatusIdx: index('feedback_app_status_idx').on(t.appId, t.status)
}));

// Two threads sharing a table. `visibility` has no default here either: the
// route decides, never the caller. See the migration.
const feedbackMessages = pgTable('feedback_messages', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  feedbackId: uuid('feedback_id').notNull().references(() => feedback.id, { onDelete: 'cascade' }),
  visibility: text('visibility').notNull(),              // internal | user
  authorKind: text('author_kind').notNull().default('operator'), // user | operator | agent
  authorId: text('author_id').notNull().default(''),
  body: text('body').notNull().default(''),
  pending: boolean('pending').notNull().default(false),  // an AI draft awaiting a human
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  threadIdx: index('feedback_messages_thread_idx').on(t.feedbackId, t.visibility, t.createdAt)
}));

const workItems = pgTable('work_items', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),                            // I-1 upward, per app
  title: text('title').notNull().default(''),
  context: text('context').notNull().default(''),        // one-line statement for the list
  body: text('body').notNull().default(''),
  status: text('status').notNull().default('open'),      // open | in_progress | done | wont_do
  priority: text('priority').notNull().default('P2'),
  size: text('size').notNull().default(''),
  type: text('type').notNull().default('bug'),           // bug | feature | chore
  area: text('area').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  doneAt: timestamp('done_at', { withTimezone: true })
}, (t) => ({
  appKeyUniq: uniqueIndex('work_items_app_key_uniq').on(t.appId, t.key),
  appStatusIdx: index('work_items_app_status_idx').on(t.appId, t.status)
}));

const workItemRelations = pgTable('work_item_relations', {
  fromId: uuid('from_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  toId: uuid('to_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull()   // relates_to | blocks | parent | duplicate_of | supersedes
});

const feedbackWorkItems = pgTable('feedback_work_items', {
  feedbackId: uuid('feedback_id').notNull().references(() => feedback.id, { onDelete: 'cascade' }),
  workItemId: uuid('work_item_id').notNull().references(() => workItems.id, { onDelete: 'cascade' })
});

// Per-app sequential keys, incremented in the inserting transaction. MAX+1
// races; two submissions in the same moment would collide on the unique index.
const appCounters = pgTable('app_counters', {
  appId: uuid('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),                          // feedback | work
  n: integer('n').notNull().default(0)
});

// ── agent sign-in and approvals ───────────────────────────────────────────────
// See migrations/0019_hosted.sql for what each column is for.
const cliLogins = pgTable('cli_logins', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  deviceCodeHash: text('device_code_hash').notNull(),
  userCode: text('user_code').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  clientPublicKey: text('client_public_key'),
  client: jsonb('client').notNull().default(sql`'{}'::jsonb`),
  manifest: jsonb('manifest'),
  source: text('source').notNull().default('cli'),
  status: text('status').notNull().default('pending'), // pending | approved | denied | consumed
  kind: text('kind'), // app | account
  appSlug: text('app_slug'),
  appAllowance: integer('app_allowance').notNull().default(0),
  approvedByUserId: uuid('approved_by_user_id'),
  tokenId: uuid('token_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({
  deviceUniq: uniqueIndex('cli_logins_device_uniq').on(t.deviceCodeHash),
  userCodeUniq: uniqueIndex('cli_logins_user_code_uniq').on(t.userCode)
}));

const approvals = pgTable('approvals', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  kind: text('kind').notNull(),
  tokenId: uuid('token_id').notNull(),
  tokenName: text('token_name').notNull().default(''),
  requiredScope: text('required_scope').notNull(),
  requestHash: text('request_hash').notNull(),
  summary: text('summary').notNull().default(''),
  details: jsonb('details').notNull().default(sql`'{}'::jsonb`),
  status: text('status').notNull().default('pending'), // pending | approved | denied | used
  decidedByUserId: uuid('decided_by_user_id'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  usedAt: timestamp('used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => ({ tokenIdx: index('approvals_token_idx').on(t.tokenId) }));

const ownerSetupLinks = pgTable('owner_setup_links', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

const appTraffic = pgTable('app_traffic', {
  appSlug: text('app_slug').notNull(),
  hour: timestamp('hour', { withTimezone: true }).notNull(),
  rxBytes: bigint('rx_bytes', { mode: 'number' }).notNull().default(0),
  txBytes: bigint('tx_bytes', { mode: 'number' }).notNull().default(0)
}, (t) => ({ pk: primaryKey({ columns: [t.appSlug, t.hour] }) }));

// ── artifacts (AI-built mini apps; migration 0021, docs/plans/artifacts.md) ──
const ts = (name) => timestamp(name, { withTimezone: true });

const artifactFolders = pgTable('artifact_folders', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  ownerId: uuid('owner_id'),
  name: text('name').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow()
});

const artifacts = pgTable('artifacts', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  publicId: text('public_id').notNull(),
  ownerId: uuid('owner_id'),
  folderId: uuid('folder_id'),
  title: text('title').notNull().default(''),
  entryFile: text('entry_file').notNull().default('index.html'),
  manifest: jsonb('manifest').notNull().default(sql`'{}'::jsonb`),
  visibility: text('visibility').notNull().default('shared'), // shared | public
  isActive: boolean('is_active').notNull().default(true),
  suspendedAt: ts('suspended_at'),
  suspendedReason: text('suspended_reason').notNull().default(''),
  sessionEpoch: integer('session_epoch').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow()
}, (t) => ({ publicIdUniq: uniqueIndex('artifacts_public_id_uniq').on(t.publicId) }));

const artifactFiles = pgTable('artifact_files', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  size: integer('size').notNull().default(0),
  contentType: text('content_type').notNull().default('application/octet-stream'),
  storageKey: text('storage_key').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow()
}, (t) => ({ nameUniq: uniqueIndex('artifact_files_name_uniq').on(t.artifactId, t.name) }));

const artifactShares = pgTable('artifact_shares', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: text('role').notNull(),
  invitedBy: uuid('invited_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow()
}, (t) => ({ emailUniq: uniqueIndex('artifact_shares_email_uniq').on(t.artifactId, t.email) }));

const artifactRecords = pgTable('artifact_records', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  collection: text('collection').notNull(),
  authorId: uuid('author_id'),
  authorEmail: text('author_email').notNull().default(''),
  data: jsonb('data').notNull().default(sql`'{}'::jsonb`),
  size: integer('size').notNull().default(0),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow()
});

const artifactBlobs = pgTable('artifact_blobs', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  userId: uuid('user_id'),
  data: jsonb('data').notNull().default(sql`'{}'::jsonb`),
  version: integer('version').notNull().default(1),
  updatedAt: ts('updated_at').notNull().defaultNow()
});

const artifactCodes = pgTable('artifact_codes', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id'),
  email: text('email').notNull(),
  codeHash: text('code_hash').notNull(),
  attempts: integer('attempts').notNull().default(0),
  ip: text('ip').notNull().default(''),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactGrants = pgTable('artifact_grants', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  codeHash: text('code_hash').notNull(),
  artifactId: uuid('artifact_id').notNull(),
  userId: uuid('user_id').notNull(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactSends = pgTable('artifact_sends', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id'),
  ownerId: uuid('owner_id'),
  kind: text('kind').notNull(), // invite | action | code
  recipient: text('recipient').notNull().default(''),
  status: text('status').notNull().default('sent'),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactFeedback = pgTable('artifact_feedback', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  source: text('source').notNull().default('local'), // local | upstream
  artifactId: uuid('artifact_id'),
  needed: text('needed').notNull(),
  tried: text('tried').notNull().default(''),
  workaround: text('workaround').notNull().default(''),
  manifest: jsonb('manifest'),
  platformVersion: text('platform_version').notNull().default(''),
  actor: text('actor').notNull().default(''),
  upstreamStatus: text('upstream_status').notNull().default('pending'), // pending | sent | failed | none
  upstreamError: text('upstream_error').notNull().default(''),
  createdAt: ts('created_at').notNull().defaultNow()
});

// ── artifact logs (migration 0022) ──
const artifactViews = pgTable('artifact_views', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  userId: uuid('user_id'),
  email: text('email').notNull().default(''),
  path: text('path').notNull().default(''),
  status: integer('status').notNull().default(200),
  ip: text('ip').notNull().default(''),
  userAgent: text('user_agent').notNull().default(''),
  referrer: text('referrer').notNull().default(''),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactApiLog = pgTable('artifact_api_log', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  userId: uuid('user_id'),
  email: text('email').notNull().default(''),
  method: text('method').notNull(),
  op: text('op').notNull(),
  target: text('target').notNull().default(''),
  recordId: text('record_id').notNull().default(''),
  status: integer('status').notNull(),
  durationMs: integer('duration_ms').notNull().default(0),
  error: text('error').notNull().default(''),
  ip: text('ip').notNull().default(''),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactReadCounts = pgTable('artifact_read_counts', {
  artifactId: uuid('artifact_id').notNull(),
  hour: ts('hour').notNull(),
  userKey: text('user_key').notNull().default(''),
  target: text('target').notNull().default(''),
  count: integer('count').notNull().default(0)
}, (t) => ({ pk: primaryKey({ columns: [t.artifactId, t.hour, t.userKey, t.target] }) }));

const artifactSignins = pgTable('artifact_signins', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  email: text('email').notNull().default(''),
  result: text('result').notNull(),
  ip: text('ip').notNull().default(''),
  userAgent: text('user_agent').notNull().default(''),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactErrors = pgTable('artifact_errors', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  kind: text('kind').notNull(),
  message: text('message').notNull().default(''),
  source: text('source').notNull().default(''),
  stack: text('stack').notNull().default(''),
  path: text('path').notNull().default(''),
  userAgent: text('user_agent').notNull().default(''),
  emails: jsonb('emails').notNull().default(sql`'[]'::jsonb`),
  count: integer('count').notNull().default(1),
  firstSeen: ts('first_seen').notNull().defaultNow(),
  lastSeen: ts('last_seen').notNull().defaultNow()
}, (t) => ({ fpUniq: uniqueIndex('artifact_errors_fp_uniq').on(t.artifactId, t.fingerprint) }));

const artifactRevisions = pgTable('artifact_revisions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  kind: text('kind').notNull().default('record'),
  target: text('target').notNull(),
  recordId: text('record_id').notNull().default(''),
  action: text('action').notNull(),
  before: jsonb('before'),
  after: jsonb('after'),
  actorId: uuid('actor_id'),
  actorEmail: text('actor_email').notNull().default(''),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactReports = pgTable('artifact_reports', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  kind: text('kind').notNull(),
  message: text('message').notNull().default(''),
  email: text('email').notNull().default(''),
  ip: text('ip').notNull().default(''),
  status: text('status').notNull().default('open'),
  createdAt: ts('created_at').notNull().defaultNow()
});

// ── artifact plans (migration 0023) ──
const artifactAccounts = pgTable('artifact_accounts', {
  userId: uuid('user_id').primaryKey(),
  plan: text('plan').notNull().default('free'),
  suspendedAt: ts('suspended_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow()
});

// ── artifact uploads and egress (migration 0024) ──
const artifactUploads = pgTable('artifact_uploads', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  artifactId: uuid('artifact_id').notNull(),
  collection: text('collection').notNull(),
  recordId: uuid('record_id').notNull(),
  name: text('name').notNull(),
  size: integer('size').notNull().default(0),
  contentType: text('content_type').notNull().default('application/octet-stream'),
  uploaderId: uuid('uploader_id'),
  uploaderEmail: text('uploader_email').notNull().default(''),
  createdAt: ts('created_at').notNull().defaultNow()
});

const artifactEgress = pgTable('artifact_egress', {
  artifactId: uuid('artifact_id').notNull(),
  month: text('month').notNull(),
  bytes: bigint('bytes', { mode: 'number' }).notNull().default(0)
}, (t) => ({ pk: primaryKey({ columns: [t.artifactId, t.month] }) }));

module.exports = { cliLogins, approvals, ownerSetupLinks, appTraffic, users, userInvites, emailChanges, webauthnCredentials, recoveryCodes, sessions, authorizationCodes, launchPasses, mobileDevices, mobileCodes, mobileTickets, userNotifications, appRedirectUris, apps, appEnvVars, deployments, authLogs, apiTokens, appHealth, pages, pageFiles, pageData, events, platformSettings, notificationRules, notificationDeliveries, pageViews, backups, customDomains, feedback, feedbackMessages, workItems, workItemRelations, feedbackWorkItems, appCounters,
  artifactFolders, artifacts, artifactFiles, artifactShares, artifactRecords, artifactBlobs, artifactCodes, artifactGrants, artifactSends, artifactFeedback,
  artifactViews, artifactApiLog, artifactReadCounts, artifactSignins, artifactErrors, artifactRevisions, artifactReports, artifactAccounts, artifactUploads, artifactEgress };
