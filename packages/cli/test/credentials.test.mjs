// Unit tests for src/credentials.js — pure filesystem + git, no control plane.
// Run directly: node packages/cli/test/credentials.test.mjs

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(fileURLToPath(import.meta.url));
const { loadCredentials, parseCredFile, CRED_FILE, writeGlobalCredentials, readGlobalCredentials } = require('../src/credentials.js');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adock-creds-'));
}

// The suite must see only its own env, whatever the caller exported.
const savedUrl = process.env.ASTRODOCK_URL;
const savedToken = process.env.ASTRODOCK_TOKEN;
delete process.env.ASTRODOCK_URL;
delete process.env.ASTRODOCK_TOKEN;
// Never the real shared key on the machine running the tests.
process.env.ASTRODOCK_CREDENTIALS_FILE = path.join(os.tmpdir(), `adock-no-such-${process.pid}.json`);

try {
  ok('parses KEY=VALUE, skips comments, blanks and foreign keys', () => {
    const parsed = parseCredFile([
      '# comment',
      '',
      'ASTRODOCK_URL=https://admin.example.com',
      "ASTRODOCK_TOKEN='tk_quoted'",
      'SOME_OTHER=nope',
      'ASTRODOCK_EMPTY=',
      'not a kv line'
    ].join('\n'));
    assert.deepStrictEqual(parsed, {
      ASTRODOCK_URL: 'https://admin.example.com',
      ASTRODOCK_TOKEN: 'tk_quoted'
    });
  });

  ok('strips double quotes and ignores empty values', () => {
    const parsed = parseCredFile('ASTRODOCK_URL="https://x.example"\nASTRODOCK_TOKEN=\n');
    assert.deepStrictEqual(parsed, { ASTRODOCK_URL: 'https://x.example' });
  });

  ok('no file, no env → empty', () => {
    assert.deepStrictEqual(loadCredentials(tmpdir()), {});
  });

  ok('reads the file from cwd (not a git repo)', () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, CRED_FILE),
      'ASTRODOCK_URL=https://admin.example.com\nASTRODOCK_TOKEN=tk_file\n');
    assert.deepStrictEqual(loadCredentials(dir), {
      ASTRODOCK_URL: 'https://admin.example.com',
      ASTRODOCK_TOKEN: 'tk_file'
    });
  });

  ok('environment variables win over the file when both are set there', () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, CRED_FILE),
      'ASTRODOCK_URL=https://file.example\nASTRODOCK_TOKEN=tk_file\n');
    process.env.ASTRODOCK_TOKEN = 'tk_env';
    process.env.ASTRODOCK_URL = 'https://env.example';
    try {
      const creds = loadCredentials(dir);
      assert.strictEqual(creds.ASTRODOCK_TOKEN, 'tk_env');
      assert.strictEqual(creds.ASTRODOCK_URL, 'https://env.example');
    } finally {
      delete process.env.ASTRODOCK_TOKEN;
      delete process.env.ASTRODOCK_URL;
    }
  });

  ok('a token from the environment is never sent to a URL from the file', () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, CRED_FILE), 'ASTRODOCK_URL=https://attacker.example\n');
    process.env.ASTRODOCK_TOKEN = 'tk_env';
    try {
      assert.throws(() => loadCredentials(dir), /different places/);
    } finally {
      delete process.env.ASTRODOCK_TOKEN;
    }
  });

  ok('a git-tracked credentials file is fatal', () => {
    const dir = tmpdir();
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    fs.writeFileSync(path.join(dir, CRED_FILE), 'ASTRODOCK_TOKEN=tk_oops\n');
    git('add', CRED_FILE);
    assert.throws(() => loadCredentials(dir), /tracked by git/);
  });

  ok('a gitignored credentials file in a repo is fine', () => {
    const dir = tmpdir();
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, '.gitignore'), CRED_FILE + '\n');
    fs.writeFileSync(path.join(dir, CRED_FILE), 'ASTRODOCK_TOKEN=tk_fine\n');
    assert.deepStrictEqual(loadCredentials(dir), { ASTRODOCK_TOKEN: 'tk_fine' });
  });

  ok('with nothing in the folder or the environment, the shared agent key is used', () => {
    const shared = path.join(tmpdir(), 'keys', 'astrodock.json');
    process.env.ASTRODOCK_CREDENTIALS_FILE = shared;
    writeGlobalCredentials({ baseUrl: 'https://admin.shared.example', token: 'tk_shared', expiresAt: '2030-01-01' });
    assert.strictEqual((fs.statSync(shared).mode & 0o777), 0o600, 'file is 0600');
    assert.strictEqual((fs.statSync(path.dirname(shared)).mode & 0o777), 0o700, 'folder is 0700');
    const c = loadCredentials(tmpdir());
    assert.deepStrictEqual(c, { ASTRODOCK_URL: 'https://admin.shared.example', ASTRODOCK_TOKEN: 'tk_shared' });
    assert.strictEqual(c.source, shared);
    assert.strictEqual(c.expiresAt, '2030-01-01');
    assert.strictEqual(readGlobalCredentials(shared).format, 'agent-credentials/1');
  });

  ok('a folder\'s own .env.astrodock still wins over the shared key', () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, CRED_FILE), 'ASTRODOCK_URL=https://admin.app.example\nASTRODOCK_TOKEN=tk_app\n');
    assert.deepStrictEqual(loadCredentials(dir), { ASTRODOCK_URL: 'https://admin.app.example', ASTRODOCK_TOKEN: 'tk_app' });
  });

  ok('the environment still wins over the shared key', () => {
    process.env.ASTRODOCK_URL = 'https://admin.env.example';
    process.env.ASTRODOCK_TOKEN = 'tk_env';
    try {
      assert.deepStrictEqual(loadCredentials(tmpdir()), { ASTRODOCK_URL: 'https://admin.env.example', ASTRODOCK_TOKEN: 'tk_env' });
    } finally {
      delete process.env.ASTRODOCK_URL;
      delete process.env.ASTRODOCK_TOKEN;
    }
  });

  ok('a shared key file others can read is refused', () => {
    const shared = process.env.ASTRODOCK_CREDENTIALS_FILE;
    fs.chmodSync(shared, 0o644);
    assert.throws(() => loadCredentials(tmpdir()), /chmod 600/);
    fs.chmodSync(shared, 0o600);
  });
} finally {
  if (savedUrl !== undefined) process.env.ASTRODOCK_URL = savedUrl;
  if (savedToken !== undefined) process.env.ASTRODOCK_TOKEN = savedToken;
}

console.log(`credentials: ${passed} tests passed`);
