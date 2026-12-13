'use strict';

// Platform self-health: probe the platform's own dependencies (DB, object store,
// runner) + disk + TLS cert, alert on state transitions, and expose the latest
// snapshot for the operator status view. Runs in the control-plane (api) process,
// which can reach all of them. The app-health monitor (runner/health.js) is separate.

const tls = require('tls');
const config = require('../config');
const { ping } = require('../db');
const { emitEvent } = require('./events');

async function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

async function probeDb() {
  try { await withTimeout(ping(), 4000); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
}

async function probeHttp(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
    return { ok: res.status < 500, status: res.status };
  } catch (err) { return { ok: false, error: err.message }; }
}

// The object store is checked through the S3 API, not by asking whether the port
// answers. SeaweedFS returns 200 on a bare GET / whether or not the S3 layer is
// usable, so the old HTTP probe went green for a store that rejected every write:
// wrong credentials, a missing bucket and a healthy store all looked identical.
// ListBuckets exercises signing, credentials and the API in one round trip.
async function probeObjectStore() {
  const { objectstore } = config;
  if (!objectstore.accessKey || !objectstore.secretKey) {
    return { ok: false, error: 'no object-store credentials configured' };
  }
  let client;
  try {
    const { S3Client, ListBucketsCommand } = require('@aws-sdk/client-s3');
    client = new S3Client({
      endpoint: objectstore.endpoint,
      region: objectstore.region,
      credentials: { accessKeyId: objectstore.accessKey, secretAccessKey: objectstore.secretKey },
      forcePathStyle: true,
      requestHandler: { requestTimeout: 4000, connectionTimeout: 4000 },
      maxAttempts: 1
    });
    const out = await withTimeout(client.send(new ListBucketsCommand({})), 5000);
    const buckets = (out.Buckets || []).map((b) => b.Name);
    return { ok: true, buckets: buckets.length, hasPlatformBucket: buckets.includes(objectstore.bucket) };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { client?.destroy(); } catch { /* ignore */ }
  }
}

// Days until the admin host's TLS cert expires (auto TLS only). null = unknown/skipped.
function probeCert() {
  if (config.tlsMode !== 'auto') return Promise.resolve({ ok: true, skipped: true });
  const host = `${config.adminSubdomain}.${config.baseDomain}`;
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const socket = tls.connect({ host, port: 443, servername: host, timeout: 4000 }, () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        if (!cert || !cert.valid_to) return finish({ ok: true, daysLeft: null });
        const daysLeft = Math.round((new Date(cert.valid_to).getTime() - Date.now()) / 864e5);
        finish({ ok: true, daysLeft });
      });
      socket.on('error', (err) => finish({ ok: false, error: err.message }));
      socket.on('timeout', () => { socket.destroy(); finish({ ok: false, error: 'timeout' }); });
    } catch (err) { finish({ ok: false, error: err.message }); }
  });
}

// An update replaces images, never the operator's docker-compose.yml, so an
// install from before the network split (Nov 2026) keeps Caddy's admin API and
// the storage core's filer on the network every app joins. From there an app
// can rewrite routing for the admin and sign-in hosts, or read every bucket.
// Nothing said so; this does. Checked from the api, which sits where apps sit.
async function probeLayout() {
  const issues = [];
  if (!/^unix:/.test(String(config.caddyAdmin || ''))) {
    issues.push({ key: 'caddy_admin', message: 'Caddy\'s admin API listens on the network every app is on, so an app could change how the dashboard and sign-in hosts are routed.' });
  }
  let host = null;
  try { host = new URL(config.objectstore.endpoint).hostname; } catch { /* no object store */ }
  if (host) {
    const filer = await probeHttp(`http://${host}:8888/`);
    if (filer.status) {
      issues.push({ key: 'storage_core', message: 'The storage core\'s filer, which has no password, answers on the network every app is on, so an app could read every bucket.' });
    }
  }
  return { legacy: issues.length > 0, issues };
}

async function probePlatform() {
  const [database, objectstore, runner, cert, layout] = await Promise.all([
    probeDb(),
    probeObjectStore(),
    probeHttp(`${config.runnerUrl}/health`),
    probeCert(),
    probeLayout()
  ]);
  return { database, objectstore, runner, cert, layout, checkedAt: new Date().toISOString() };
}

// Transition state so we only alert on down→up / up→down edges, not every cycle.
//
// A dependency has to fail this many probes in a row before it counts as down.
// The api process starts in the same second as its siblings and probes them
// immediately; SeaweedFS and the runner are not listening yet, so a single
// failed probe used to raise a CRITICAL "unreachable" alert on every boot.
const FAILURES_BEFORE_DOWN = 2;
// Two failures were not enough on their own: after an update the second probe
// came 10s after the first, SeaweedFS and the runner were still starting, and
// the dashboard said "2 Systems Down" (and alerted) for the two minutes until
// the next cycle. So for this long after the api starts, a failure is only ever
// "starting", never down.
const STARTUP_GRACE_MS = 90 * 1000;
// While anything is failing, probe this often, so "starting" turns into down or
// back to OK promptly instead of waiting out the full cycle.
const RECHECK_MS = 10000;
const DEPS = ['database', 'objectstore', 'runner'];

const state = { startedAt: null, failStreak: {}, wasDown: {} };
let last = null;

// Marks each failing dependency in `snap` as starting or down, and returns the
// up/down edges to alert on. Mutates `st`. Kept free of I/O so it can be tested.
function assess(snap, st, now = Date.now()) {
  const booting = st.startedAt != null && now - st.startedAt < STARTUP_GRACE_MS;
  const edges = [];
  for (const dep of DEPS) {
    const failing = !snap[dep].ok;
    st.failStreak[dep] = failing ? (st.failStreak[dep] || 0) + 1 : 0;
    const down = failing && !booting && st.failStreak[dep] >= FAILURES_BEFORE_DOWN;
    // Report "starting" rather than "unreachable" while a failure is unconfirmed,
    // so the dashboard doesn't accuse a dependency that is merely still booting.
    if (failing && !down) snap[dep].starting = true;
    if (down && !st.wasDown[dep]) edges.push({ dep, down: true, error: snap[dep].error || null });
    else if (!down && st.wasDown[dep]) edges.push({ dep, down: false });
    st.wasDown[dep] = down;
  }
  return edges;
}

async function checkAndAlert() {
  const snap = await probePlatform();
  for (const edge of assess(snap, state)) {
    if (edge.down) {
      emitEvent({ category: 'system', type: 'system.dependency_down', severity: 'critical',
        message: `Platform dependency "${edge.dep}" is unreachable${edge.error ? `: ${edge.error}` : ''}`,
        meta: { dependency: edge.dep } }).catch(() => {});
    } else {
      emitEvent({ category: 'system', type: 'system.dependency_up', severity: 'info',
        message: `Platform dependency "${edge.dep}" recovered`, meta: { dependency: edge.dep } }).catch(() => {});
    }
  }
  last = snap;
  if (snap.layout && snap.layout.legacy) {
    emitEvent({ category: 'system', type: 'system.legacy_layout', severity: 'critical',
      message: `This install still has the old network layout: ${snap.layout.issues.map((i) => i.message).join(' ')} Replace docker-compose.yml and the Caddyfile (Server page, or SECURITY.md "Older installs").`,
      meta: { issues: snap.layout.issues.map((i) => i.key) },
      dedupeKey: 'system:legacy_layout', dedupeWindowMs: 24 * 3600 * 1000 }).catch(() => {});
  }
  if (snap.cert && snap.cert.ok && typeof snap.cert.daysLeft === 'number' && snap.cert.daysLeft <= 14) {
    emitEvent({ category: 'system', type: 'system.cert_expiring', severity: 'warning',
      message: `TLS certificate for the admin host expires in ${snap.cert.daysLeft} day(s)`,
      meta: { daysLeft: snap.cert.daysLeft }, dedupeKey: 'system:cert_expiring', dedupeWindowMs: 24 * 3600 * 1000 }).catch(() => {});
  }
  return snap;
}

function getLast() { return last; }

// Asked for before the loop's first probe has finished: the api has only just
// started, so a failure here is a sibling still booting, not an outage.
async function firstSnapshot() {
  const snap = await probePlatform();
  for (const dep of DEPS) if (!snap[dep].ok) snap[dep].starting = true;
  return snap;
}

function startPlatformHealth(intervalMs = 120000) {
  state.startedAt = Date.now();
  let timer = null;
  const tick = async () => {
    let snap = null;
    try { snap = await checkAndAlert(); } catch { /* keep the loop alive */ }
    const failing = snap && DEPS.some((d) => !snap[d]?.ok);
    timer = setTimeout(tick, failing ? RECHECK_MS : intervalMs);
    if (timer.unref) timer.unref();
  };
  tick();
}

module.exports = {
  probeLayout, probePlatform, checkAndAlert, startPlatformHealth, getLast, firstSnapshot,
  assess, FAILURES_BEFORE_DOWN, STARTUP_GRACE_MS };
