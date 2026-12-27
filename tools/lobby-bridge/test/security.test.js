import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isLoopbackHost, loadToken, parsePage, tokenMatches } from '../src/security.js';

test('only loopback Host headers pass', () => {
  for (const ok of ['127.0.0.1:47810', 'localhost:47810', 'LOCALHOST', '[::1]:47810']) assert.equal(isLoopbackHost(ok), true, ok);
  for (const bad of [undefined, '', 'evil.example', 'localhost.evil.example', '127.0.0.1.evil.example:47810', '192.168.0.2:47810']) {
    assert.equal(isLoopbackHost(bad), false, String(bad));
  }
});

test('--origin takes a page address and yields the origin a browser reports', () => {
  assert.deepEqual(parsePage('https://example.github.io/vr-lobby/#x'), {
    origin: 'https://example.github.io',
    page: 'https://example.github.io/vr-lobby/',
  });
  for (const bad of ['*', 'null', 'file:///x', 'https://*.example.com']) assert.throws(() => parsePage(bad), /--origin/);
});

test('tokens match only when equal', () => {
  assert.equal(tokenMatches('abc', 'abc'), true);
  for (const bad of ['abd', 'ab', 'abcd', '', null, undefined]) assert.equal(tokenMatches(bad, 'abc'), false);
  assert.equal(tokenMatches('', ''), false);
});

test('the token is made once, kept private, and replaced on demand', () => {
  const root = mkdtempSync(join(tmpdir(), 'lobby-bridge-'));
  try {
    const dir = join(root, 'config');
    const token = loadToken(dir);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(loadToken(dir), token);
    if (process.platform !== 'win32') {
      const file = join(dir, 'token');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      chmodSync(file, 0o644);
      loadToken(dir);
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    assert.notEqual(loadToken(dir, true), token);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
