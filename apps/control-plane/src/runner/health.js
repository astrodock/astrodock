'use strict';

const http = require('http');
const os = require('os');
const { execSync } = require('child_process');
const { eq, lt } = require('drizzle-orm');
const config = require('../config');
const { db, schema } = require('../db');
const { emitEvent } = require('../lib/events');
const { getSetting } = require('../lib/settings');
const { appStatus, pm2List } = require('./process-control');
const { appUrl } = require('../lib/env-compute');

const CHECK_INTERVAL = 60_000;
const FAILURE_THRESHOLD = 3;
const HEALTH_TIMEOUT = 5_000;

const states = new Map();
function getState(slug) {
  if (!states.has(slug)) {
    states.set(slug, { consecutiveFailures: 0, alertSent: false, downSince: null, lastCheck: null, lastStatus: 'unknown', responseTime: null, proc: null });
  }
  return states.get(slug);
}

// Load persisted state on boot so alert/down-since survive a control-plane restart.
async function loadStates() {
  try {
    const rows = await db.select().from(schema.appHealth);
    for (const r of rows) {
      states.set(r.slug, {
        consecutiveFailures: r.consecutiveFailures || 0,
        alertSent: !!r.alertSent,
        downSince: r.downSince || null,
        lastCheck: r.lastCheck ? new Date(r.lastCheck).toISOString() : null,
        lastStatus: r.status || 'unknown',
        responseTime: r.responseTime ?? null,
        proc: r.proc || null
      });
    }
  } catch (err) { console.error('[health] loadStates failed:', err.message); }
}

async function persistState(slug, s) {
  const row = {
    slug, status: s.lastStatus, consecutiveFailures: s.consecutiveFailures,
    downSince: s.downSince ? new Date(s.downSince) : null, alertSent: s.alertSent,
    lastCheck: s.lastCheck ? new Date(s.lastCheck) : null, responseTime: s.responseTime ?? null,
    proc: s.proc || null, updatedAt: new Date()
  };
  try {
    await db.insert(schema.appHealth).values(row)
      .onConflictDoUpdate({ target: schema.appHealth.slug, set: row });
  } catch (err) { console.error('[health] persist failed:', err.message); }
}

function probe(app) {
  return new Promise((resolve) => {
    const host = require('../lib/isolation').inContainer(app) ? `app-${app.slug}` : 'localhost';
    const start = Date.now();
    const req = http.get({ host, port: app.port, path: '/health', timeout: HEALTH_TIMEOUT }, (res) => {
      res.resume();
      res.on('end', () => resolve({ ok: true, responseTime: Date.now() - start }));
    });
    req.on('error', () => resolve({ ok: false, responseTime: null }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, responseTime: null }); });
  });
}

function downEmail(app, state, name = 'Astrodock') {
  return {
    to: config.email.alertTo,
    subject: `[${name}] ${app.name} is DOWN`,
    html: `<h2 style="color:#dc2626">App Down</h2><p><strong>${app.name}</strong> (${app.slug}) failed ${state.consecutiveFailures} consecutive health checks.</p><p>URL: ${appUrl(app)}<br>Port: ${app.port}<br>Down Since: ${state.downSince ? new Date(state.downSince).toUTCString() : '—'}</p><hr><p style="color:#888;font-size:12px">${name} Health Monitor</p>`
  };
}
function recoveryEmail(app, state, name = 'Astrodock') {
  const mins = state.downSince ? Math.round((Date.now() - new Date(state.downSince).getTime()) / 60000) : '?';
  return {
    to: config.email.alertTo,
    subject: `[${name}] ${app.name} has RECOVERED`,
    html: `<h2 style="color:#0d9668">App Recovered</h2><p><strong>${app.name}</strong> (${app.slug}) is back online after ~${mins} min.</p><p>URL: ${appUrl(app)}</p><hr><p style="color:#888;font-size:12px">${name} Health Monitor</p>`
  };
}

// Health transitions flow through the event spine: each records an audit row and
// delivers the attached email (Stage 11 generalizes delivery to configured channels).
async function emitDown(app, state) {
  const name = await require('../lib/instance').getName();
  emitEvent({
    category: 'health', type: 'app.down', severity: 'critical',
    appSlug: app.slug, targetType: 'app', targetId: app.slug,
    message: `${app.name} failed ${state.consecutiveFailures} consecutive health checks`,
    meta: { port: app.port, url: appUrl(app), downSince: state.downSince },
    email: downEmail(app, state, name)
  }).catch(() => {});
}
async function emitRecovered(app, state) {
  const name = await require('../lib/instance').getName();
  emitEvent({
    // warning (not info) so it routes alongside the down alert it clears
    category: 'health', type: 'app.recovered', severity: 'warning',
    appSlug: app.slug, targetType: 'app', targetId: app.slug,
    message: `${app.name} recovered`,
    meta: { url: appUrl(app) },
    email: recoveryEmail(app, state, name)
  }).catch(() => {});
}

async function checkAll() {
  let apps;
  try { apps = await db.select().from(schema.apps).where(eq(schema.apps.provisioned, true)); }
  catch (err) { console.error('[health] fetch apps failed:', err.message); return; }

  const procs = pm2List();
  const active = new Set(apps.map((a) => a.slug));
  for (const slug of states.keys()) if (!active.has(slug)) states.delete(slug);

  // A Node app the last deploy moved into a container, whose PM2 process is still
  // running because routing had not moved yet when the deploy finished. Once the
  // move is a few minutes old the reconciler has republished routing, so the old
  // process is serving nobody.
  for (const app of apps) {
    if (app.nodeIsolation !== 'container' || app.runtimeType === 'docker') continue;
    if (!procs.some((p) => p.name === app.slug)) continue;
    if (Date.now() - new Date(app.updatedAt).getTime() < 5 * 60 * 1000) continue;
    try {
      execSync(`pm2 delete ${app.slug} 2>&1`, { timeout: 15000 });
      execSync('pm2 save 2>&1', { timeout: 15000 });
      console.log(`[health] stopped the leftover PM2 process for ${app.slug}`);
    } catch { /* gone already */ }
  }

  for (const app of apps) {
    const state = getState(app.slug);
    state.proc = appStatus(app, procs);
    state.lastCheck = new Date().toISOString();

    if (state.proc && state.proc.status === 'stopped') {
      if (state.alertSent) emitRecovered(app, state);
      Object.assign(state, { lastStatus: 'stopped', consecutiveFailures: 0, alertSent: false, downSince: null, responseTime: null });
      await persistState(app.slug, state);
      continue;
    }

    const result = await probe(app);
    if (result.ok) {
      if (state.alertSent) emitRecovered(app, state);
      Object.assign(state, { consecutiveFailures: 0, alertSent: false, downSince: null, lastStatus: 'healthy', responseTime: result.responseTime });
    } else {
      state.consecutiveFailures++;
      if (state.consecutiveFailures === 1) state.downSince = new Date();
      if (state.consecutiveFailures >= FAILURE_THRESHOLD) {
        state.lastStatus = 'down';
        if (!state.alertSent) { emitDown(app, state); state.alertSent = true; }
      } else {
        state.lastStatus = 'degraded';
      }
    }
    await persistState(app.slug, state);
  }
}

function getHealthData() {
  return [...states.entries()].map(([slug, s]) => ({ slug, ...s }));
}

function getServerMetrics() {
  const total = os.totalmem();
  const free = os.freemem();
  const load = os.loadavg();
  let disk = { total: '-', used: '-', available: '-', usedPercent: 0 };
  try {
    const parts = execSync('df -h / | tail -1', { encoding: 'utf8', timeout: 3000 }).trim().split(/\s+/);
    disk = { total: parts[1] || '-', used: parts[2] || '-', available: parts[3] || '-', usedPercent: parseInt(parts[4], 10) || 0 };
  } catch { /* ignore */ }
  return {
    uptime: os.uptime(),
    memory: { total, free, usedPercent: Math.round(((total - free) / total) * 100) },
    cpu: { load1m: load[0], load5m: load[1], load15m: load[2] },
    disk
  };
}

// Prune time-series logs older than their configured retention (Postgres has no
// native TTL). Retention windows are operator-editable settings.
async function pruneLogs() {
  const authDays = await getSetting('logging.auth_log_retention_days', 90);
  try { await db.delete(schema.authLogs).where(lt(schema.authLogs.createdAt, new Date(Date.now() - authDays * 864e5))); }
  catch (err) { console.error('[health] auth-log prune failed:', err.message); }

  const viewDays = await getSetting('logging.page_view_retention_days', 90);
  try { await db.delete(schema.pageViews).where(lt(schema.pageViews.createdAt, new Date(Date.now() - viewDays * 864e5))); }
  catch (err) { console.error('[health] page-view prune failed:', err.message); }

  // Artifact logs: views, data calls, sign-ins, errors, record history.
  try { await require('../lib/artifacts/logs').prune(); }
  catch (err) { console.error('[health] artifact-log prune failed:', err.message); }

  // Keep deployment history bounded (logs already capped per-row).
  try { await db.delete(schema.deployments).where(lt(schema.deployments.createdAt, new Date(Date.now() - 90 * 864e5))); }
  catch (err) { console.error('[health] deployment prune failed:', err.message); }

  // Expired sessions. Nothing ever removed them, so the table only grew: 18 rows
  // going back two months on the live platform, of which one was live.
  try { await require('../lib/sessions').pruneExpired(); }
  catch (err) { console.error('[health] session prune failed:', err.message); }

  // Mobile sign-in codes and tickets once expired, and inbox rows after 90 days.
  try { await require('../lib/mobile').pruneExpired(); }
  catch (err) { console.error('[health] mobile prune failed:', err.message); }
}

// Re-check active custom domains' ownership TXT; alert on DNS drift (deduped).
async function checkDomains() {
  const { verifyOwnership } = require('../lib/domains');
  let rows;
  try { rows = await db.select().from(schema.customDomains).where(eq(schema.customDomains.status, 'active')); }
  catch { return; }
  for (const d of rows) {
    const ok = await verifyOwnership(d);
    db.update(schema.customDomains).set({ lastCheckedAt: new Date() }).where(eq(schema.customDomains.id, d.id)).catch(() => {});
    if (!ok) {
      emitEvent({
        category: 'system', type: 'domain.dns_drift', severity: 'warning',
        message: `Custom domain ${d.hostname} is missing its verification TXT record`,
        meta: { hostname: d.hostname },
        dedupeKey: `domain:drift:${d.hostname}`, dedupeWindowMs: 12 * 3600 * 1000
      }).catch(() => {});
    }
  }
}

// Alert when disk passes the configured threshold (deduped to ~6h so it doesn't spam).
async function checkDisk() {
  try {
    const m = getServerMetrics();
    const threshold = await getSetting('alerts.disk_threshold_percent', 85);
    if (m.disk && m.disk.usedPercent >= threshold) {
      emitEvent({
        category: 'system', type: 'system.disk_high', severity: 'warning',
        message: `Disk usage at ${m.disk.usedPercent}% (threshold ${threshold}%)`,
        meta: { usedPercent: m.disk.usedPercent, used: m.disk.used, total: m.disk.total },
        dedupeKey: 'system:disk_high', dedupeWindowMs: 6 * 3600 * 1000
      }).catch(() => {});
    }
  } catch (err) { console.error('[health] disk check failed:', err.message); }
}

function startHealthChecker() {
  console.log('[health] starting (60s interval)');
  loadStates()
    .then(() => checkAll())
    .catch((e) => console.error('[health] initial check failed:', e.message));
  pruneLogs();
  checkDisk();
  setInterval(() => checkAll().catch((e) => console.error('[health] cycle failed:', e.message)), CHECK_INTERVAL);
  setInterval(() => checkDisk(), 5 * 60 * 1000);
  setInterval(() => checkDomains().catch(() => {}), 30 * 60 * 1000);
  setInterval(() => pruneLogs(), 24 * 60 * 60 * 1000);
  require('./traffic').start();
}

module.exports = { startHealthChecker, getHealthData, getServerMetrics };
