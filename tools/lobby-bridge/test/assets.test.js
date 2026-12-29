import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import { MAX_ASSET_BYTES, readAssetFile, sniffAsset } from '../src/assets.js';
import { startBridge } from '../src/bridge.js';

const ORIGIN = 'http://localhost:5173';
const TOKEN = 'test-token';
const example = (/** @type {string} */ name) => fileURLToPath(new URL(`../../../protocol/examples/assets/${name}`, import.meta.url));

/** @type {string} */
let dir;
before(() => void (dir = mkdtempSync(join(tmpdir(), 'lobby-assets-'))));
after(() => rmSync(dir, { recursive: true, force: true }));

test('the example files are what they claim', async () => {
  for (const [name, mime] of [['house.glb', 'model/gltf-binary'], ['planks.png', 'image/png'], ['chime.wav', 'audio/wav']]) {
    const file = await readAssetFile(example(name));
    assert.equal(file.mime, mime);
    assert.deepEqual(file.bytes, readFileSync(example(name)));
  }
  assert.equal(sniffAsset(Buffer.from([0xff, 0xfb, 0x90, 0])), 'audio/mpeg');
  assert.equal(sniffAsset(Buffer.from('ID3\x04')), 'audio/mpeg');
  assert.equal(sniffAsset(Buffer.from('OggS')), 'audio/ogg');
  assert.equal(sniffAsset(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniffAsset(Buffer.alloc(0)), null);
});

test('only asset files are read, and errors do not give away what is in others', async () => {
  const secret = join(dir, 'secret.png');
  writeFileSync(secret, 'the password is swordfish');
  const big = join(dir, 'big.wav');
  writeFileSync(big, '');
  truncateSync(big, MAX_ASSET_BYTES + 1);
  mkdirSync(join(dir, 'folder.png'));
  /** @type {Array<[string, string, RegExp]>} */
  const cases = [
    ['house.glb', 'invalid', /absolute/],
    ['/etc/passwd', 'invalid', /not supported/],
    [join(dir, 'scene.gltf'), 'invalid', /self-contained \.glb/],
    [join(dir, 'none.png'), 'not_found', /no file/],
    [join(dir, 'folder.png'), 'invalid', /cannot be read/],
    [secret, 'invalid', /does not|do not match/],
    [big, 'limit', /4 MiB/],
  ];
  for (const [path, code, message] of cases) {
    await assert.rejects(readAssetFile(path), (/** @type {any} */ err) => {
      assert.equal(err.code, code, path);
      assert.match(err.message, message);
      assert.doesNotMatch(err.message, /swordfish/);
      return true;
    });
  }
});

/** @type {Awaited<ReturnType<typeof startBridge>>} */
let bridge;
/** @type {Client} */
let client;
/** @type {Array<{ op: string, args: any }>} */
let ops;

beforeEach(async () => {
  bridge = await startBridge({ port: 0, origins: [ORIGIN], token: TOKEN, requestTimeoutMs: 200 });
  ops = [];
  client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${bridge.port}/mcp`)));
});
afterEach(async () => {
  await client.close();
  await bridge.close();
});

/** A page that takes `delayMs` over an upload. */
async function page(delayMs = 0) {
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=${TOKEN}`, { origin: ORIGIN });
  ws.on('message', (data) => {
    const { id, op, args } = JSON.parse(data.toString());
    if (op === undefined) return;
    ops.push({ op, args });
    const result = op === 'asset_put' ? { hash: 'ab', size: Buffer.from(args.data_b64, 'base64').length } : { assets: [] };
    setTimeout(() => ws.send(JSON.stringify({ id, ok: true, result })), delayMs);
  });
  await once(ws, 'message');
}

/** @param {string} name @param {Record<string, unknown>} args */
async function call(name, args) {
  const res = /** @type {any} */ (await client.callTool({ name, arguments: args }));
  return { isError: res.isError === true, text: /** @type {string} */ (res.content[0].text) };
}

/** @param {string} path @param {RequestInit} [init] */
async function http(path, init = {}) {
  const res = await fetch(`http://127.0.0.1:${bridge.port}/api/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, ...init.headers },
  });
  return { status: res.status, body: /** @type {any} */ (await res.json()) };
}

test('world_upload_asset sends a file by path, and waits longer for it than for other ops', async () => {
  await page(400);
  const { isError, text } = await call('world_upload_asset', { path: example('planks.png') });
  assert.equal(isError, false, text);
  assert.match(text, /"hash": ?"ab"/);
  assert.deepEqual(ops, [
    { op: 'asset_put', args: { mime: 'image/png', data_b64: readFileSync(example('planks.png')).toString('base64') } },
  ]);
});

test('world_upload_asset takes the largest asset as base64', async () => {
  await page();
  const { isError, text } = await call('world_upload_asset', { mime: 'audio/wav', data_b64: Buffer.alloc(MAX_ASSET_BYTES, 7).toString('base64') });
  assert.equal(isError, false, text);
  assert.match(text, new RegExp(String(MAX_ASSET_BYTES)));
});

test('world_upload_asset says what is missing or too much', async () => {
  assert.match((await call('world_upload_asset', { path: example('house.glb') })).text, /page/i); // none connected
  await page();
  for (const [args, message] of /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
    [{}, /either path or data_b64/],
    [{ path: '/a.png', data_b64: 'AA==' }, /either path or data_b64/],
    [{ data_b64: 'AA==' }, /needs mime/],
    [{ data_b64: Buffer.alloc(MAX_ASSET_BYTES + 3).toString('base64'), mime: 'audio/wav' }, /4 MiB/],
  ])) {
    const { isError, text } = await call('world_upload_asset', args);
    assert.equal(isError, true);
    assert.match(text, message);
  }
  assert.deepEqual(ops, []);
});

test('world_assets and world_play_sound send their ops', async () => {
  await page();
  await call('world_assets', {});
  await call('world_play_sound', { id: 'bell', stop: true });
  assert.deepEqual(ops, [{ op: 'asset_list', args: {} }, { op: 'play_sound', args: { id: 'bell', stop: true } }]);
});

test('plain HTTP: the file is the body', async () => {
  const body = readFileSync(example('house.glb'));
  assert.equal((await http('asset', { method: 'POST', body })).body.error.code, 'no_page');
  await page();
  const typed = await http('asset', { method: 'POST', body, headers: { 'Content-Type': 'model/gltf-binary' } });
  assert.deepEqual(typed, { status: 200, body: { ok: true, result: { hash: 'ab', size: body.length } } });
  assert.equal(ops[0].args.mime, 'model/gltf-binary');
  await http('asset', { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(ops[1].args.mime, undefined);
  assert.deepEqual((await http('assets')).body, { ok: true, result: { assets: [] } });
});

test('plain HTTP: refuses other types, nothing, too much and strangers', async () => {
  await page();
  const refused = async (/** @type {RequestInit} */ init) => (await http('asset', { method: 'POST', ...init })).body.error;
  assert.match((await refused({ body: '{}', headers: { 'Content-Type': 'application/json' } })).message, /image\/png/);
  assert.match((await refused({ body: '', headers: { 'Content-Type': 'image/png' } })).message, /no body/);
  assert.equal((await http('asset', { method: 'POST', body: 'x', headers: { Authorization: 'Bearer no' } })).status, 401);
  const tooMuch = await refused({ body: Buffer.alloc(MAX_ASSET_BYTES + 1), headers: { 'Content-Type': 'audio/wav' } });
  assert.equal(tooMuch.code, 'limit');
  assert.deepEqual(ops, []);
});
