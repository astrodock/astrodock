'use strict';

// What this instance is called, so someone running more than one can tell them
// apart: in the browser tab, the dashboard, the sign-in page, approval pages,
// emails, alerts and the CLI. Not secret: /setup/status returns it to anyone.

const settings = require('./settings');

const KEY = 'platform.instance_name';
const DEFAULT_NAME = 'Astrodock';
const MAX_LENGTH = 60;

/** Trimmed, control characters removed, length capped. Empty means the default. */
function clean(value) {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LENGTH);
}

async function getName() {
  try { return clean(await settings.getSetting(KEY, DEFAULT_NAME)) || DEFAULT_NAME; }
  catch { return DEFAULT_NAME; }
}

module.exports = { KEY, DEFAULT_NAME, MAX_LENGTH, clean, getName };
