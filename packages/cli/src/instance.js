'use strict';

// Which instance a command is about to act on, printed first by whoami, login,
// apply, deploy and deploy:watch, so someone with more than one can see it is
// the right one. Read from the instance's public /setup/status. An instance from
// before the name existed, or one that cannot be reached, is named by its URL.

async function instanceName(baseUrl) {
  try {
    const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/setup/status`, {
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return '';
    const json = await res.json();
    // eslint-disable-next-line no-control-regex -- a name is printed to a terminal
    return typeof json?.instanceName === 'string' ? json.instanceName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';
  } catch { return ''; }
}

function instanceLine(name, baseUrl) {
  const url = String(baseUrl).replace(/\/$/, '');
  return name ? `Instance: ${name} (${url})` : `Instance: ${url}`;
}

async function printInstance(baseUrl, log = console.log) {
  log(instanceLine(await instanceName(baseUrl), baseUrl));
}

module.exports = { instanceName, instanceLine, printInstance };
