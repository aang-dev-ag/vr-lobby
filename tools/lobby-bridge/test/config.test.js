import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { loadBridgeConfig, normalizeProvider } from '../src/config.js';

/** @type {string[]} */
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'bridge-cfg-'));
  dirs.push(d);
  return d;
}

test('missing default config returns empty config; explicit missing path throws', () => {
  const d = tempDir();
  assert.deepEqual(loadBridgeConfig({ configDir: d }), { file: null, defaultProvider: null, providers: [] });
  assert.throws(() => loadBridgeConfig({ configDir: d, explicitPath: join(d, 'nope.json') }), /Cannot read config file/);
});

test('loads full bridge config with stdio, relay, ws, http providers and env secrets', () => {
  const d = tempDir();
  const file = join(d, 'config.json');
  writeFileSync(file, JSON.stringify({
    port: 48000,
    origins: ['https://example.com/vr-lobby/'],
    workspace: join(d, 'ws'),
    stt: { url: 'http://127.0.0.1:8090/inference', keyEnv: 'TEST_STT_KEY' },
    mcp: { bind: '127.0.0.1', port: 48001, publicUrl: 'http://127.0.0.1:48001/mcp' },
    defaultProvider: 'mac-open',
    providers: [
      { id: 'local-oc', command: 'opencode', models: ['m1', 'm2'], model: 'm1', effort: 'high' },
      { id: 'mac-open', name: 'Mac OpenCode', transport: 'relay', url: 'ws://127.0.0.1:47820/acp', tokenEnv: 'TEST_ACP_KEY', agent: 'opencode' },
      { id: 'raw-ws', url: 'wss://example.com/acp', token: 'inline-tok', headers: { 'X-Custom': '1' } },
      { id: 'raw-http', url: 'https://example.com/acp', remoteCwd: '/srv/work' },
    ],
  }));

  const cfg = loadBridgeConfig({ configDir: d, env: { TEST_STT_KEY: 'stt-secret', TEST_ACP_KEY: 'acp-secret' } });
  assert.equal(cfg.port, 48000);
  assert.deepEqual(cfg.pages, [{ origin: 'https://example.com', page: 'https://example.com/vr-lobby/' }]);
  assert.equal(cfg.stt?.key, 'stt-secret');
  assert.equal(cfg.defaultProvider, 'mac-open');
  assert.equal(cfg.providers.length, 4);
  assert.equal(cfg.providers[0].transport, 'stdio');
  assert.equal(cfg.providers[0].name, 'OpenCode');
  assert.equal(cfg.providers[0].askMode, 'build');
  assert.equal(cfg.providers[0].isolate, 'opencode');
  assert.equal(cfg.providers[0].model, 'm1');
  assert.equal(cfg.providers[0].effort, 'high');
  assert.deepEqual(cfg.providers[0].models, ['m1', 'm2']);
  assert.equal(cfg.providers[1].transport, 'relay');
  assert.equal(cfg.providers[1].token, 'acp-secret');
  assert.equal(cfg.providers[1].agent, 'opencode');
  assert.equal(cfg.providers[2].transport, 'ws');
  assert.equal(cfg.providers[2].token, 'inline-tok');
  assert.deepEqual(cfg.providers[2].headers, { 'X-Custom': '1' });
  assert.equal(cfg.providers[3].transport, 'http');
  assert.equal(cfg.providers[3].remoteCwd, '/srv/work');
});

test('rejects invalid provider configs and auto modes under mode', () => {
  assert.throws(() => normalizeProvider({ id: 'Bad Id', command: 'opencode' }), /id must match/);
  assert.throws(() => normalizeProvider({ id: 'a', transport: 'relay', url: 'http://127.0.0.1:47820/acp' }), /ws: or wss:/);
  assert.throws(() => normalizeProvider({ id: 'a', command: 'opencode', mode: 'auto' }), /decides for itself/);
  assert.throws(() => normalizeProvider({ id: 'a', command: 'codex', mode: 'agent' }), /decides for itself/);
  assert.throws(() => normalizeProvider({ id: 'a', command: 'opencode', mode: 'build', allowAutoMode: true }), /cannot be used together/);
  const d = tempDir();
  writeFileSync(join(d, 'config.json'), JSON.stringify({
    defaultProvider: 'missing',
    providers: [{ id: 'p1', command: 'opencode' }],
  }));
  assert.throws(() => loadBridgeConfig({ configDir: d }), /does not match any entry/);
});
