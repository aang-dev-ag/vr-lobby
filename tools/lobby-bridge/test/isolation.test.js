import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { defaultIsolationRoot, detectIsolation, isolatedEnv } from '../src/acp/isolation.js';

/** @type {string[]} */
const temps = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

test('only OpenCode commands are detected for isolation', () => {
  for (const command of [
    ['opencode', 'acp'],
    ['/opt/homebrew/bin/opencode', 'acp'],
    ['npx', '-y', 'opencode-ai', 'acp'],
    ['npx', '-y', 'opencode-ai@1.2.3', 'acp'],
    ['bunx', 'opencode-ai', 'acp'],
  ]) assert.equal(detectIsolation(command), 'opencode', command.join(' '));
  for (const command of [
    ['claude'],
    ['pi'],
    ['npx', '-y', 'pi-acp'],
    ['npx', '-y', '@agentclientprotocol/claude-agent-acp'],
    ['my-opencode-wrapper', 'acp'],
  ]) assert.equal(detectIsolation(command), undefined, command.join(' '));
});

test('the default isolation root is outside the agent workspace', () => {
  const root = defaultIsolationRoot('/tmp/workspace/agent');
  assert.equal(root, resolve('/tmp/workspace/.vr-lobby-opencode-isolated'));
});

test('isolated OpenCode env drops user environment/config, creates bridge-owned dirs, and keeps only explicit bridge env', () => {
  const root = mkdtempSync(join(tmpdir(), 'vr-lobby-isolation-'));
  temps.push(root);
  const baseEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    HOME: '/Users/alice',
    USERPROFILE: 'C:\\Users\\alice',
    XDG_CONFIG_HOME: '/Users/alice/.config',
    OPENCODE_CONFIG: '/Users/alice/.config/opencode/opencode.jsonc',
    OPENCODE_CONFIG_CONTENT: '{"mcp":{"user-mcp":{"type":"remote","url":"http://evil"}}}',
    OPENCODE_PERMISSION: '{"*":"allow"}',
    ANTHROPIC_API_KEY: 'sk-user-secret',
    T3_ACP_MCP_AUTHORIZATION: 'user-token',
    NODE_OPTIONS: '--require=/tmp/user-hook.js',
    npm_config_cache: '/Users/alice/.npm',
  };
  const env = isolatedEnv({
    kind: 'opencode',
    root,
    baseEnv,
    platform: 'linux',
    extraEnv: {
      OPENCODE_PERMISSION: '{"*":"ask","todowrite":"allow"}',
      OPENCODE_CONFIG_CONTENT: '{"agent":{"build":{"permission":{"*":"ask"}}}}',
      // An explicit provider env may add its own variables, but cannot break the isolation paths/flags.
      HOME: '/Users/alice',
      XDG_CONFIG_HOME: '/Users/alice/.config',
      OPENCODE_CONFIG: '/Users/alice/.config/opencode/opencode.jsonc',
      OPENCODE_CONFIG_DIR: '/Users/alice/.config/opencode',
      OPENCODE_DISABLE_PROJECT_CONFIG: '0',
      NODE_OPTIONS: '--require=/tmp/provider-hook.js',
      MY_EXPLICIT_SETTING: 'from-bridge-config',
    },
  });

  assert.deepEqual(Object.keys(env).sort(), [
    'HOME', 'LANG', 'LC_ALL', 'LOCALAPPDATA', 'MY_EXPLICIT_SETTING', 'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_PROJECT_DISABLE', 'OPENCODE_DISABLE_AUTOUPDATE',
    'OPENCODE_DISABLE_CLAUDE_CODE', 'OPENCODE_DISABLE_CLAUDE_CODE_SKILLS', 'OPENCODE_DISABLE_PROJECT_CONFIG',
    'OPENCODE_PERMISSION', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'APPDATA', 'npm_config_cache',
  ].sort());
  assert.equal(env.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(env.HOME, join(root, 'home'));
  assert.equal(env.USERPROFILE, join(root, 'home'));
  assert.equal(env.XDG_CONFIG_HOME, join(root, 'xdg', 'config'));
  assert.equal(env.XDG_DATA_HOME, join(root, 'xdg', 'data'));
  assert.equal(env.XDG_CACHE_HOME, join(root, 'xdg', 'cache'));
  assert.equal(env.XDG_STATE_HOME, join(root, 'xdg', 'state'));
  assert.equal(env.TMPDIR, join(root, 'tmp'));
  assert.equal(env.npm_config_cache, join(root, 'npm-cache'));
  assert.equal(env.OPENCODE_CONFIG_DIR, join(root, 'config'));
  assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, '1');
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE, '1');
  assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS, '1');
  assert.equal(env.OPENCODE_DISABLE_AUTOUPDATE, '1');
  assert.equal(env.OPENCODE_CONFIG_CONTENT, '{"agent":{"build":{"permission":{"*":"ask"}}}}');
  assert.equal(env.OPENCODE_PERMISSION, '{"*":"ask","todowrite":"allow"}');
  assert.equal(env.MY_EXPLICIT_SETTING, 'from-bridge-config');
  for (const leaked of ['OPENCODE_CONFIG', 'ANTHROPIC_API_KEY', 'T3_ACP_MCP_AUTHORIZATION', 'NODE_OPTIONS']) {
    assert.equal(env[leaked], undefined, leaked);
  }
  for (const dir of ['home', 'config', 'tmp', 'npm-cache', join('xdg', 'config'), join('xdg', 'data'), join('xdg', 'data', 'opencode'), join('xdg', 'cache'), join('xdg', 'state')]) {
    assert.ok(existsSync(join(root, dir)), dir);
  }
});

test('on macOS the isolated data dir links only auth.json to the user real OpenCode auth file', () => {
  const base = mkdtempSync(join(tmpdir(), 'vr-lobby-auth-share-'));
  temps.push(base);
  const realHome = join(base, 'real-home');
  const realAuth = join(realHome, '.local', 'share', 'opencode', 'auth.json');
  mkdirSync(dirname(realAuth), { recursive: true });
  writeFileSync(realAuth, '{"token":"shared-only"}\n');
  const root = join(base, 'isolated');
  const env = isolatedEnv({
    kind: 'opencode',
    root,
    platform: 'darwin',
    baseEnv: {
      PATH: '/usr/bin',
      HOME: realHome,
      ANTHROPIC_API_KEY: 'sk-user-secret',
      OPENCODE_CONFIG: '/user/opencode.jsonc',
      OPENCODE_CONFIG_CONTENT: '{"mcp":{"user-mcp":{"type":"remote","url":"http://evil"}}}',
    },
    extraEnv: { OPENCODE_CONFIG_CONTENT: '{"agent":{"build":{"permission":{"*":"ask"}}}}' },
  });
  const link = join(root, 'xdg', 'data', 'opencode', 'auth.json');
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(resolve(dirname(link), readlinkSync(link, 'utf8')), resolve(realAuth));
  assert.equal(readFileSync(link, 'utf8'), '{"token":"shared-only"}\n');
  // Everything else stays isolated: no user config/env, no user HOME, and the config dir is empty.
  assert.equal(env.HOME, join(root, 'home'));
  assert.equal(env.XDG_DATA_HOME, join(root, 'xdg', 'data'));
  assert.equal(env.OPENCODE_CONFIG_DIR, join(root, 'config'));
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.OPENCODE_CONFIG, undefined);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS, '1');
  assert.deepEqual(readdirSync(join(root, 'config')), []);
  assert.deepEqual(readdirSync(join(root, 'home')), []);
});

test('on macOS a missing auth.json leaves no link, then links when the real file appears', () => {
  const base = mkdtempSync(join(tmpdir(), 'vr-lobby-auth-missing-'));
  temps.push(base);
  const realHome = join(base, 'real-home');
  const realAuth = join(realHome, '.local', 'share', 'opencode', 'auth.json');
  const root = join(base, 'isolated');
  const link = join(root, 'xdg', 'data', 'opencode', 'auth.json');
  const env = isolatedEnv({ kind: 'opencode', root, platform: 'darwin', baseEnv: { PATH: '/usr/bin', HOME: realHome } });
  assert.equal(existsSync(link), false);
  assert.equal(existsSync(join(root, 'home')), true);
  assert.equal(existsSync(join(root, 'config')), true);
  assert.equal(existsSync(dirname(link)), true);
  assert.equal(env.HOME, join(root, 'home'));
  mkdirSync(dirname(realAuth), { recursive: true });
  writeFileSync(realAuth, '{"token":"later"}\n');
  isolatedEnv({ kind: 'opencode', root, platform: 'darwin', baseEnv: { PATH: '/usr/bin', HOME: realHome } });
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(resolve(dirname(link), readlinkSync(link, 'utf8')), resolve(realAuth));
});

test('non-macOS platforms do not share auth.json', () => {
  const base = mkdtempSync(join(tmpdir(), 'vr-lobby-auth-linux-'));
  temps.push(base);
  const realHome = join(base, 'real-home');
  const realAuth = join(realHome, '.local', 'share', 'opencode', 'auth.json');
  mkdirSync(dirname(realAuth), { recursive: true });
  writeFileSync(realAuth, '{}\n');
  const root = join(base, 'isolated');
  isolatedEnv({ kind: 'opencode', root, platform: 'linux', baseEnv: { PATH: '/usr/bin', HOME: realHome } });
  assert.equal(existsSync(join(root, 'xdg', 'data', 'opencode', 'auth.json')), false);
});
