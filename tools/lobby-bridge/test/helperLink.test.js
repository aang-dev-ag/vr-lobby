import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { HELPER_VERSION } from '../src/helperLink.js';
import { readCommandLine, winArgument } from './winArgument.js';

const BIN = fileURLToPath(new URL('../bin/lobby-bridge.js', import.meta.url));
const HELPER = fileURLToPath(new URL('../../desktop-agent/desktop-agent.ps1', import.meta.url));
const ORIGIN = 'https://example.github.io';
const STT = String.raw`"C:\Program Files\whisper\cli.exe" -m "D:\my models\" -p "say \"hi\"" -f {file}`;

/** @type {string} */
let root;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'lobby link '))));
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const helperDir = () => join(root, 'helper');
const linkFile = () => join(helperDir(), 'bridge.json');
/** @param {...string} args */
const run = (...args) => {
  const { status, stderr } = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd: root });
  return { status, stderr };
};
const config = () => ['--config-dir', join(root, 'config')];
const readLink = () => JSON.parse(readFileSync(linkFile(), 'utf8'));

test('--link-helper writes down how to start the bridge, with the options exactly as given', () => {
  const options = [...config(), '--origin', `${ORIGIN}/vr-lobby/`, '--stt-cmd', STT, '--port=50123'];
  const { status, stderr } = run(...options.slice(0, 2), '--link-helper', ...options.slice(2, 4), '--helper-dir', helperDir(), ...options.slice(4));
  assert.equal(status, 0, stderr);
  const link = readLink();
  assert.deepEqual(link.args, options);
  assert.equal(link.node, process.execPath);
  assert.equal(link.script, BIN);
  assert.equal(link.port, 50123);
  assert.equal(link.tokenFile, join(root, 'config', 'token'));
  const token = readFileSync(link.tokenFile, 'utf8').trim();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!stderr.includes(token), 'the token is not shown');
  assert.deepEqual(readdirSync(helperDir()), ['bridge.json'], 'nothing half-written is left');
  assert.match(stderr, /https:\/\/example\.github\.io/);
});

test('linking again replaces the link, and --unlink-helper removes it', () => {
  assert.equal(run('--link-helper', `--helper-dir=${helperDir()}`, ...config()).status, 0);
  assert.deepEqual(readLink().args, config());
  assert.equal(run('--link-helper', '--helper-dir', helperDir(), ...config(), '--port', '50124').status, 0);
  assert.equal(readLink().port, 50124);
  assert.equal(run('--unlink-helper', '--helper-dir', helperDir()).status, 0);
  assert.equal(existsSync(linkFile()), false);
  assert.match(run('--unlink-helper', '--helper-dir', helperDir()).stderr, /No bridge was linked/);
});

test('what cannot work later is refused now, and nothing is written', () => {
  for (const [options, why] of /** @type {Array<[string[], RegExp]>} */ ([
    [['--stdio'], /--stdio/],
    [['--pair'], /--pair/],
    [['--new-token'], /--new-token/],
    [['--unlink-helper'], /--unlink-helper/],
    [['--from-helper', 'x'], /--from-helper/],
    [['--port', '80'], /1024/],
    [['--port', 'x'], /--port/],
    [['--origin', '*'], /--origin/],
    [['--stt-cmd', 'whisper'], /\{file\}/],
  ])) {
    const { status, stderr } = run('--link-helper', '--helper-dir', helperDir(), ...config(), ...options);
    assert.equal(status, 1, options.join(' '));
    assert.match(stderr, why);
    assert.equal(existsSync(linkFile()), false, options.join(' '));
  }
  assert.match(run('--helper-dir', helperDir()).stderr, /--helper-dir goes with/);
});

test('without --helper-dir it needs an installed helper, on Windows', () => {
  const env = { ...process.env, LOCALAPPDATA: join(root, 'nothing here') };
  const { status, stderr } = spawnSync(process.execPath, [BIN, '--link-helper', ...config()], { encoding: 'utf8', env });
  assert.equal(status, 1);
  assert.match(stderr, process.platform === 'win32' ? /not installed/ : /Windows only/);
});

test('it says so when the installed helper is too old', () => {
  mkdirSync(helperDir());
  const link = (/** @type {number} */ version) => {
    writeFileSync(join(helperDir(), 'desktop-agent.ps1'), `# x\r\n$ProtocolVersion = ${version}\r\n`);
    return run('--link-helper', '--helper-dir', helperDir(), ...config()).stderr;
  };
  assert.match(link(HELPER_VERSION - 1), /cannot do this yet/);
  assert.doesNotMatch(link(HELPER_VERSION), /cannot do this yet/);
});

test('started as the helper starts it, the bridge serves the page and stops when its input closes', async () => {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const port = /** @type {import('node:net').AddressInfo} */ (free.address()).port;
  free.close();
  await once(free, 'close');
  assert.equal(run('--link-helper', '--helper-dir', helperDir(), ...config(), '--origin', ORIGIN, '--port', String(port)).status, 0);
  const link = readLink();
  const logFile = join(helperDir(), 'bridge.log');
  const child = spawn(link.node, [link.script, ...link.args, '--from-helper', logFile], { cwd: link.cwd, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  try {
    const token = readFileSync(link.tokenFile, 'utf8').trim();
    /** @type {WebSocket | undefined} */
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/page?token=${token}`, { origin: ORIGIN });
      page = await new Promise((done) => ws.on('message', () => done(ws)).on('error', () => setTimeout(() => done(undefined), 100)));
    }
    assert.ok(page, 'the page is connected');
    const exit = once(child, 'exit');
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    const log = readFileSync(logFile, 'utf8');
    assert.match(log, /Lobby page connected/);
    assert.ok(!log.includes(token), 'the token is not in the log');
    assert.equal(stderr, '');
  } finally {
    child.kill();
  }
});

test('an argument is quoted the way Windows programs read it', () => {
  for (const [value, quoted] of [
    ['--port', '--port'],
    ['', '""'],
    ['a b', '"a b"'],
    ['a\tb', '"a\tb"'],
    [String.raw`C:\lobby\x.js`, String.raw`C:\lobby\x.js`],
    [String.raw`C:\my lobby\x.js`, String.raw`"C:\my lobby\x.js"`],
    [String.raw`C:\my lobby\ `.trimEnd(), String.raw`"C:\my lobby\\"`],
    ['say "hi"', String.raw`"say \"hi\""`],
    [String.raw`a\"b`, String.raw`"a\\\"b"`],
    [String.raw`a\\"`, String.raw`"a\\\\\""`],
    [String.raw`plain\ `.trimEnd(), String.raw`plain\ `.trimEnd()],
  ]) {
    assert.equal(winArgument(value), quoted);
    assert.deepEqual(readCommandLine(winArgument(value)), [value]);
  }
  assert.deepEqual(readCommandLine(['--stt-cmd', STT, '', '--port', '1'].map(winArgument).join(' ')), ['--stt-cmd', STT, '', '--port', '1']);
  const alphabet = ['\\', '\\', '"', ' ', 'a', '\t'];
  for (let n = 0; n < 20_000; n++) {
    let rest = n;
    let value = '';
    for (; rest > 0; rest = Math.floor(rest / 6)) value += alphabet[rest % 6];
    assert.deepEqual(readCommandLine(`${winArgument(value)} end`), [value, 'end']);
  }
});

test('the helper quotes by the same rule as the copy tested here', () => {
  const body = /function ConvertTo-WinArgument[^\n]*\n([\s\S]*?)\n\}/.exec(readFileSync(HELPER, 'utf8').replaceAll('\r\n', '\n'))?.[1] ?? '';
  // \z where JavaScript has $: in .NET, $ also matches in front of a last line break.
  for (const part of [String.raw`'[\s"]'`, String.raw`'(\\*)"', '$1$1\"'`, String.raw`'(\\+)\z', '$1$1'`, `'"' + $escaped + '"'`]) {
    assert.ok(body.includes(part), part);
  }
});
