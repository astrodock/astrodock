'use strict';

// Keeps one app's build from taking the server down with it.
//
// Builds run on the same machine as every live app. On a 2 GB server with no
// swap, a single large frontend build used all of the memory; the kernel then
// spent half an hour re-reading running programs from disk, nothing answered,
// and only a power cycle ended it. The build timeout did not help: it stopped
// the shell it had started and left the build itself running.
//
// So, before a build: is there room for one? (`plan`)
// And during it (`runGuarded`): the whole process tree is measured, and stopped,
// all of it, when it passes its cap, when the server itself runs low, or when
// its time is up. It is also marked as the first thing for the kernel to kill.
//
// Containers read the host's /proc/meminfo, so these numbers are the server's.
// Without /proc (a Mac, in development) nothing is measured and only the
// timeout applies.

const fs = require('fs');
const { spawn } = require('child_process');
const config = require('../config');
const { limitsFor } = require('../lib/isolation');

const MIN_BUILD_MB = 512;   // less than this and an ordinary install fails anyway
const RESERVE_MB = 256;     // left for the platform and the running apps
const FLOOR_MB = 96;        // memory and swap together; below it the server is about to stall
const POLL_MS = 400;
const TAIL = 256 * 1024;    // of output kept

/** The server's memory in MB: { availableMb, swapFreeMb }, or null when it cannot be read. */
function readMemory(text) {
  let t = text;
  if (t === undefined) {
    try { t = fs.readFileSync('/proc/meminfo', 'utf8'); } catch { return null; }
  }
  const mb = (key) => { const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(t); return m ? Math.floor(Number(m[1]) / 1024) : null; };
  const availableMb = mb('MemAvailable');
  return availableMb === null ? null : { availableMb, swapFreeMb: mb('SwapFree') || 0 };
}

/** The most a build of this app may use. More than the app gets to run: bundlers are hungry. */
function buildCapMb(app) {
  const caps = limitsFor(app);
  return config.limits.buildMemoryMb || Math.min(Math.max(caps.memoryMb, 2048), caps.max.memoryMb);
}

/**
 * Whether there is room to build this app now, and how much it may use. Throws,
 * in words for the deploy log, when there is not.
 */
function plan(app, memory = readMemory()) {
  const cap = buildCapMb(app);
  if (!memory) return { capMb: cap, note: null };
  const room = memory.availableMb + memory.swapFreeMb - RESERVE_MB;
  const has = `${memory.availableMb} MB of memory${memory.swapFreeMb ? ` and ${memory.swapFreeMb} MB of swap` : ' and no swap'} free`;
  if (room < MIN_BUILD_MB) {
    throw new Error(`Not enough memory to build safely: the server has ${has}, and a build needs at least ${MIN_BUILD_MB + RESERVE_MB} MB. `
      + 'Nothing was changed. Add swap, move to a larger server, or stop an app you are not using, then deploy again.');
  }
  const capMb = Math.min(cap, room);
  return { capMb, note: `The server has ${has}. This build may use up to ${capMb} MB.` };
}

// Every process descended from `root`, itself included. By parent, not by
// process group: a build tool can start a group of its own.
function descendants(root) {
  const children = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      // The command name is in brackets and may hold spaces or brackets itself.
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(name));
    } catch { /* gone */ }
  }
  const out = [];
  const todo = [root];
  while (todo.length) {
    const pid = todo.pop();
    if (out.includes(pid)) continue;
    out.push(pid);
    todo.push(...(children.get(pid) || []));
  }
  return out;
}

// What a process holds that nothing else shares: its own memory, plus any of it
// already pushed out to swap.
function ownMb(pid) {
  try {
    const t = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = (key) => Number((new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(t) || [])[1] || 0);
    return (kb('RssAnon') + kb('RssShmem') + kb('VmSwap')) / 1024;
  } catch { return 0; }
}

/**
 * Run a shell command as `ids`, within `capMb`. Resolves with its output;
 * rejects, with the output on err.stdout, when it fails or is stopped.
 */
function runGuarded(command, { cwd, env, ids = null, capMb, timeoutMs, label = 'Command' }) {
  return new Promise((resolve, reject) => {
    const measured = fs.existsSync('/proc/self/status');
    // Raising the score needs no privilege, and everything it starts inherits it.
    const first = measured ? '{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null; ' : '';
    const child = spawn('sh', ['-c', first + command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'], ...(ids || {}) });
    let output = '';
    let stopped = null;
    let known = [];
    const keep = (d) => { output += d; if (output.length > TAIL * 2) output = output.slice(-TAIL); };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);

    const killAll = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      let pids = known;
      if (measured) { try { pids = [...new Set([...known, ...descendants(child.pid)])]; } catch { /* use what was seen */ } }
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    };
    const stop = (why) => { if (!stopped) { stopped = why; killAll(); } };

    const timer = setTimeout(() => stop(`${label} was stopped after ${Math.round(timeoutMs / 1000)} seconds, the most a build step may take.`), timeoutMs);
    const poll = !measured ? null : setInterval(() => {
      try { known = descendants(child.pid); } catch { return; }
      const used = Math.round(known.reduce((n, pid) => n + ownMb(pid), 0));
      if (used > capMb) {
        stop(`${label} was stopped: it reached ${used} MB of memory, over its limit of ${capMb} MB. The apps on this server were not affected. `
          + 'Build it on your own machine and deploy the result, or move to a larger server.');
        return;
      }
      const m = readMemory();
      if (m && m.availableMb + m.swapFreeMb < FLOOR_MB) stop(`${label} was stopped: the server was about to run out of memory (${m.availableMb} MB left).`);
    }, POLL_MS);

    let ended = false;
    const end = (code, signal, error) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      const text = output.slice(-TAIL).trim();
      if (!stopped && !error && code === 0) { resolve(text); return; }
      const err = new Error(stopped || (error ? `${label} could not start: ${error.message}`
        : signal ? `${label} was killed (${signal}). The server may have run out of memory.` : `${label} failed (exit ${code}).`));
      err.stdout = text;
      reject(err);
    };
    child.on('error', (e) => end(null, null, e));
    child.on('close', (code, signal) => end(code, signal));
    // Something it left running can hold the pipes open after it has exited.
    child.on('exit', (code, signal) => setTimeout(() => end(code, signal), 2000));
  });
}

module.exports = { readMemory, buildCapMb, plan, runGuarded, MIN_BUILD_MB, RESERVE_MB };
