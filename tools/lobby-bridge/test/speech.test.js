import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import { startBridge } from '../src/bridge.js';
import { startRelay } from '../src/relay.js';
import { cleanTranscript, createTranscriber, loadSpeechModule, parseCommand, readSpeechWav } from '../src/transcribe.js';

const NODE = JSON.stringify(process.execPath).replaceAll('\\\\', '\\');
const scripts = mkdtempSync(join(tmpdir(), 'stt-scripts-'));
/** Recordings go in here, so that what is left of them can be counted. The name is one a shell would act on. */
const recordings = mkdtempSync(join(tmpdir(), 'stt $(touch pwned); & '));
after(() => {
  rmSync(scripts, { recursive: true, force: true });
  rmSync(recordings, { recursive: true, force: true });
});

// os.tmpdir() reads TMPDIR on Linux and macOS, and TEMP, then TMP, on Windows.
const TEMP_VARS = ['TMPDIR', 'TEMP', 'TMP'];
const oldTemp = TEMP_VARS.map((name) => process.env[name]);
beforeEach(() => {
  for (const name of TEMP_VARS) process.env[name] = recordings;
});
/** @type {Array<() => unknown>} */
let cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
  TEMP_VARS.forEach((name, i) => {
    if (oldTemp[i] === undefined) delete process.env[name];
    else process.env[name] = oldTemp[i];
  });
});

/** The command for a transcriber written here. @param {string} body */
let made = 0;
const fake = (/** @type {string} */ body, rest = '{file}') => {
  const path = join(scripts, `fake ${++made}.cjs`);
  writeFileSync(path, `const fs = require('node:fs'); const args = process.argv.slice(2);\n${body}`);
  return `${NODE} "${path}" ${rest}`;
};

/** @param {number} [samples] @param {(wav: Buffer) => void} [spoil] */
function wav(samples = 16_000, spoil = () => {}) {
  const b = Buffer.alloc(44 + samples * 2, 1);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(samples * 2, 40);
  spoil(b);
  return b.toString('base64');
}

/** @param {Promise<unknown>} promise @param {string} code */
const fails = (promise, code) => assert.rejects(promise, (/** @type {any} */ err) => (assert.equal(err.code, code), true));
const leftOver = () => readdirSync(recordings);

test('the command is split like a person reads it, and nothing in it is a shell\'s', () => {
  assert.deepEqual(parseCommand('whisper-cli -m "/my models/base.bin" -f {file}'), ['whisper-cli', '-m', '/my models/base.bin', '-f', '{file}']);
  assert.deepEqual(parseCommand('  x \t \'a "b" c\' --in={file} "" "say \\"hi\\""'), ['x', 'a "b" c', '--in={file}', '', 'say "hi"']);
  assert.deepEqual(parseCommand('"C:\\Program Files\\w.exe" C:\\m.bin {file}'), ['C:\\Program Files\\w.exe', 'C:\\m.bin', '{file}']);
  assert.deepEqual(parseCommand('x {file} ; rm -rf ~ | $(id) `id` > out && y'), [
    'x', '{file}', ';', 'rm', '-rf', '~', '|', '$(id)', '`id`', '>', 'out', '&&', 'y',
  ]);
});

test('a command or address that cannot work is refused at start-up', () => {
  for (const [opts, message] of /** @type {Array<[any, RegExp]>} */ ([
    [{ cmd: '' }, /empty/],
    [{ cmd: 'x' }, /needs \{file\}/],
    [{ cmd: '{file} x' }, /start with the program/],
    [{ cmd: 'x "{file}' }, /never closed/],
    [{ cmd: 'x {file}', url: 'http://127.0.0.1/' }, /only one of/],
    [{ cmd: 'x {file}', model: 'm' }, /goes with --stt-url/],
    [{ cmd: 'x {file}', module: { path: 'm.js', transcribe: () => '' } }, /only one of/],
    [{ url: 'http://127.0.0.1/', module: { path: 'm.js', transcribe: () => '' } }, /only one of/],
    [{ url: 'localhost' }, /needs an address/],
    [{ url: 'file:///etc/passwd' }, /http/],
    [{ url: 'http://me:pw@127.0.0.1/' }, /LOBBY_STT_KEY/],
  ])) {
    assert.throws(() => createTranscriber(opts), message);
  }
});

test('only the agreed WAV gets through', () => {
  assert.equal(readSpeechWav(wav(1)).length, 46);
  assert.equal(readSpeechWav(wav(480_000)).length, 960_044);
  const bad = [
    undefined, 7, '', 'not base64!', Buffer.from('hello').toString('base64'), wav(0), wav(480_001),
    wav(10, (b) => b.write('OggS', 0, 'latin1')),
    wav(10, (b) => b.writeUInt16LE(2, 22)), // stereo
    wav(10, (b) => b.writeUInt32LE(48_000, 24)),
    wav(10, (b) => b.writeUInt16LE(3, 20)), // float
    wav(10, (b) => b.writeUInt32LE(4_000_000_000, 40)),
    wav(10, (b) => b.writeUInt32LE(0, 4)),
  ];
  for (const b64 of bad) assert.throws(() => readSpeechWav(b64), { code: 'invalid' });
});

test('a transcript is one clean line, and a sound is no request', () => {
  assert.equal(cleanTranscript('[00:00:00.000 --> 00:00:02.000]   put a ball\n[00:00:02.000 --> 00:00:03.000]  here\n'), 'put a ball here');
  assert.equal(cleanTranscript(' red\u001b[31m\u0000 ball\r\n'), 'red [31m ball');
  assert.equal(cleanTranscript('x'.repeat(5000)).length, 4000);
  for (const sound of ['', ' \n', '[BLANK_AUDIO]', '(music) [ Silence ]\n']) assert.equal(cleanTranscript(sound), '');
});

test('--stt-cmd: gets a private file as one argument, and the file is gone afterwards', async () => {
  const cmd = fake(
    `const st = fs.statSync(args[1]), dir = fs.statSync(require('node:path').dirname(args[1]));
     console.error('loading the model');
     console.log('heard ' + JSON.stringify([args.length, args[0], args[2], st.size, (st.mode & 0o777).toString(8), (dir.mode & 0o777).toString(8), args[1], process.env.LOBBY_STT_KEY ?? null]));`,
    '"$HOME;" {file} --lang=en',
  );
  /** @type {string[]} */
  const logged = [];
  process.env.LOBBY_STT_KEY = 'secret-key';
  cleanups.push(() => delete process.env.LOBBY_STT_KEY);
  const t = createTranscriber({ cmd, log: (l) => logged.push(l) });
  const got = JSON.parse((await t.transcribe(wav(100))).slice('heard '.length));
  const file = got.splice(6, 1)[0];
  assert.deepEqual(got, [3, '$HOME;', '--lang=en', 244, process.platform === 'win32' ? got[4] : '600', process.platform === 'win32' ? got[5] : '700', null]);
  assert.ok(file.startsWith(recordings));
  assert.equal(existsSync(file), false);
  assert.deepEqual(leftOver(), []);
  assert.equal(existsSync('pwned'), false);
  assert.deepEqual(logged, ['Speech command says: loading the model']);
});

test('--stt-cmd: what is said is never run', async () => {
  const said = '$(touch pwned) `touch pwned`; touch pwned && {file} "\'';
  const t = createTranscriber({ cmd: fake(`console.log(${JSON.stringify(said)})`) });
  assert.equal(await t.transcribe(wav()), said);
  assert.equal(existsSync('pwned'), false);
});

test('--stt-cmd: a failure, a missing program and silence are told apart, and leave no recording', async () => {
  /** @type {string[]} */
  const logged = [];
  const log = (/** @type {string} */ l) => void logged.push(l);
  await fails(createTranscriber({ cmd: fake("console.error('no model\\u001b[2J'); process.exit(3)"), log }).transcribe(wav()), 'stt_failed');
  await fails(createTranscriber({ cmd: '/no/such/program {file}', log }).transcribe(wav()), 'stt_failed');
  await fails(createTranscriber({ cmd: fake("console.log('[BLANK_AUDIO]')"), log }).transcribe(wav()), 'stt_empty');
  assert.match(logged.join('\n'), /no model\[2J\n.*code 3\n.*could not start/);
  assert.deepEqual(leftOver(), []);
});

test('--stt-cmd: a hanging command is ended, with what it started, and leaves no recording', async () => {
  const pidFile = join(scripts, 'pid');
  const cmd = fake(
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
     // Holds the pipes open after its parent is gone.
     require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' });
     setInterval(() => {}, 1000);`,
  );
  const t = createTranscriber({ cmd, timeoutMs: 700 });
  const startMs = Date.now();
  await fails(t.transcribe(wav()), 'stt_timeout');
  assert.ok(Date.now() - startMs < 2500);
  assert.deepEqual(leftOver(), []);
  assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0));
});

test('stopping the bridge ends the command and deletes its recording', async () => {
  const t = createTranscriber({ cmd: fake('setInterval(() => {}, 1000)') });
  const result = fails(t.transcribe(wav()), 'stt_failed');
  while (leftOver().length === 0) await new Promise((r) => setTimeout(r, 5));
  await t.close();
  await result;
  assert.deepEqual(leftOver(), []);
});

test('one recording at a time, in order, and not endlessly many', async () => {
  const t = createTranscriber({ cmd: fake("setTimeout(() => console.log(fs.statSync(args[0]).size), 40)") });
  const all = [1, 2, 3, 4].map((n) => t.transcribe(wav(n)));
  await fails(t.transcribe(wav(5)), 'stt_busy');
  assert.deepEqual(await Promise.all(all), ['46', '48', '50', '52']);
  assert.equal(await t.transcribe(wav(6)), '56');
});

/** @param {(req: import('node:http').IncomingMessage, body: Buffer, res: import('node:http').ServerResponse) => void} answer */
async function sttServer(answer) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    answer(req, Buffer.concat(chunks), res);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/inference`;
}

test('--stt-url: posts the WAV as "file", with the model and the key, and reads "text"', async () => {
  /** @type {any} */
  let seen;
  const url = await sttServer(async (req, body, res) => {
    const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': String(req.headers['content-type']) } }).formData();
    const file = /** @type {File} */ (form.get('file'));
    seen = [req.method, req.headers.authorization, form.get('model'), file.name, file.type, Buffer.from(await file.arrayBuffer()).toString('base64')];
    res.end(JSON.stringify({ text: ' a red ball\n' }));
  });
  /** @type {string[]} */
  const logged = [];
  const t = createTranscriber({ url, model: 'base', key: 'secret-key', log: (l) => logged.push(l) });
  const clip = wav(50);
  assert.equal(await t.transcribe(clip), 'a red ball');
  assert.deepEqual(seen, ['POST', 'Bearer secret-key', 'base', 'speech.wav', 'audio/wav', clip]);
  assert.equal([...logged, t.about].join().includes('secret-key'), false);
  assert.deepEqual(leftOver(), []);
  await createTranscriber({ url }).transcribe(clip);
  assert.deepEqual(seen.slice(1, 3), [undefined, null]);
});

test('--stt-url: refusals, redirects, nonsense and silence are failures, not transcripts', async () => {
  let elsewhere = 0;
  const other = await sttServer((_req, _body, res) => (elsewhere++, res.end('{"text":"x"}')));
  /** @type {Array<(res: import('node:http').ServerResponse) => void>} */
  const answers = [
    (res) => res.writeHead(500).end('secret-key'),
    (res) => res.writeHead(307, { Location: other }).end(),
    (res) => res.end('<html>'),
    (res) => res.end('{"error":"x"}'),
    (res) => res.end('null'),
    (res) => res.end(JSON.stringify({ text: 'x'.repeat(300_000) })),
  ];
  let i = 0;
  const url = await sttServer((_req, _body, res) => answers[i](res));
  /** @type {string[]} */
  const logged = [];
  const t = createTranscriber({ url, key: 'secret-key', log: (l) => logged.push(l) });
  for (; i < answers.length; i++) await fails(t.transcribe(wav(10)), 'stt_failed');
  assert.equal(elsewhere, 0);
  assert.equal(logged.join().includes('secret-key'), false);
  const silent = await sttServer(() => {});
  await fails(createTranscriber({ url: silent, timeoutMs: 100 }).transcribe(wav(10)), 'stt_timeout');
  await fails(createTranscriber({ url: 'http://127.0.0.1:1/' }).transcribe(wav(10)), 'stt_failed');
});

/** A module written here, as `--stt-module` would name it. @param {string} body */
const plugin = (body, ext = 'mjs') => {
  const path = join(scripts, `plugin ${++made}.${ext}`);
  writeFileSync(path, body);
  return path;
};

test('--stt-module: gets the recording, the key and the model, and answers with a string or { text }', async () => {
  /** @type {string[]} */
  const logged = [];
  const module = await loadSpeechModule(
    plugin(`export default async (wav, { signal, key, model, log }) => {
      log('connecting');
      return { text: ['heard', wav.length, wav.toString('latin1', 0, 4), key, model, signal.aborted].join(' ') };
    };`),
  );
  const t = createTranscriber({ module, model: 'base', key: 'secret-key', log: (l) => logged.push(l) });
  assert.equal(await t.transcribe(wav(100)), 'heard 244 RIFF secret-key base false');
  assert.deepEqual(logged, ['Speech module says: connecting']);
  assert.match(String(t.about), /plugin \d+\.mjs/);
  assert.equal([...logged, t.about].join().includes('secret-key'), false);
  assert.deepEqual(leftOver(), []);
  const old = createTranscriber({ module: await loadSpeechModule(plugin("module.exports = () => ' a red ball\\n';", 'cjs')) });
  assert.equal(await old.transcribe(wav()), 'a red ball');
});

test('--stt-module: a file that is missing, broken or exports no function is refused at start-up', async () => {
  await assert.rejects(loadSpeechModule(join(scripts, 'no such.mjs')), /could not load/);
  await assert.rejects(loadSpeechModule(plugin('export default (')), /could not load/);
  await assert.rejects(loadSpeechModule(plugin('export const transcribe = () => "x";')), /export a function as its default/);
  await assert.rejects(loadSpeechModule(''), /needs the name/);
});

test('--stt-module: a failure, nonsense and silence are told apart, and one that hangs does not hold up the next', async () => {
  /** @type {string[]} */
  const logged = [];
  const log = (/** @type {string} */ l) => void logged.push(l);
  /** @param {import('../src/transcribe.js').SpeechModuleFn} transcribe @param {number} [timeoutMs] */
  const using = (transcribe, timeoutMs) => createTranscriber({ module: { path: 'x', transcribe }, log, timeoutMs });
  await fails(using(() => { throw new Error('no route to the other machine'); }).transcribe(wav()), 'stt_failed');
  await fails(using(/** @type {any} */ (() => 7)).transcribe(wav()), 'stt_failed');
  await fails(using(/** @type {any} */ (() => null)).transcribe(wav()), 'stt_failed');
  await fails(using(() => '[BLANK_AUDIO]').transcribe(wav()), 'stt_empty');
  assert.match(logged.join('\n'), /no route to the other machine\n.*without a text/);

  let calls = 0;
  /** @type {AbortSignal | undefined} */
  let seen;
  const t = using((_wav, { signal }) => ((seen = signal), ++calls === 1 ? new Promise(() => {}) : 'second'), 100);
  const first = fails(t.transcribe(wav()), 'stt_timeout');
  assert.equal(await t.transcribe(wav()), 'second');
  await first;
  assert.equal(calls, 2);

  const stopped = using((_wav, { signal }) => ((seen = signal), new Promise(() => {})));
  const result = fails(stopped.transcribe(wav()), 'stt_failed');
  await new Promise((r) => setTimeout(r, 20));
  await stopped.close();
  await result;
  assert.equal(seen?.aborted, true);
});

test('the relay: a bridge elsewhere has its recording written down by a program here, with the key', async () => {
  const relayed = createTranscriber({ cmd: fake("const n = fs.statSync(args[0]).size; console.log(n === 46 ? '[BLANK_AUDIO]' : 'heard ' + n)") });
  const relay = await startRelay({ host: '127.0.0.1', port: 0, transcriber: relayed, key: 'secret-key' });
  cleanups.push(() => relay.close());
  const url = `http://127.0.0.1:${relay.port}/inference`;
  /** @type {string[]} */
  const logged = [];
  const log = (/** @type {string} */ l) => void logged.push(l);
  assert.equal(await createTranscriber({ url, key: 'secret-key', log }).transcribe(wav(100)), 'heard 244');
  await fails(createTranscriber({ url, key: 'secret-key', log }).transcribe(wav(1)), 'stt_empty');
  await fails(createTranscriber({ url, key: 'wrong', log }).transcribe(wav(100)), 'stt_failed');
  await fails(createTranscriber({ url, log }).transcribe(wav(100)), 'stt_failed');
  assert.match(logged.join('\n'), /401\n.*401/);
  assert.equal(logged.join().includes('secret-key'), false);
  const post = (/** @type {RequestInit} */ init) => fetch(url, { method: 'POST', headers: { Authorization: 'Bearer secret-key' }, ...init });
  const form = new FormData();
  form.set('file', new Blob(['MZ evil']), 'speech.wav');
  assert.deepEqual([(await fetch(url)).status, (await post({ body: 'hello' })).status, (await post({ body: form })).status], [405, 400, 400]);
  assert.equal((await post({ body: Buffer.alloc(3 * 1024 * 1024) })).status, 413);
  assert.deepEqual(leftOver(), []);
});

test('the relay: listens beyond this machine only with a key, and only with a program', async () => {
  const cmd = fake("console.log('x')");
  await assert.rejects(startRelay({ host: '0.0.0.0', port: 0, transcriber: createTranscriber({ cmd }) }), /LOBBY_STT_KEY/);
  await assert.rejects(startRelay({ host: '127.0.0.1', port: 0, transcriber: createTranscriber() }), /needs --stt-cmd/);
});

const ORIGIN = 'http://localhost:5173';

/** @param {import('../src/transcribe.js').Transcriber} [transcriber] */
async function lobby(transcriber) {
  const bridge = await startBridge({ port: 0, origins: [ORIGIN], token: 't', transcriber });
  cleanups.push(() => bridge.close());
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=t`, { origin: ORIGIN });
  /** @type {any[]} */
  const frames = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
  await once(ws, 'message');
  const transcript = async () => {
    for (;;) {
      const at = frames.findIndex((f) => f.event === 'transcript');
      if (at >= 0) return frames.splice(at, 1)[0];
      await once(ws, 'message');
    }
  };
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${bridge.port}/mcp`)));
  cleanups.push(() => client.close());
  /** @param {string} name @param {Record<string, unknown>} [args] */
  const call = async (name, args = {}) => /** @type {any} */ (await client.callTool({ name, arguments: args }));
  return { ws, transcript, call, send: (/** @type {object} */ m) => ws.send(JSON.stringify(m)) };
}

test('what the player says reaches the agent as a spoken request, and the page as a transcript', async () => {
  const { send, transcript, call } = await lobby(createTranscriber({ cmd: fake("console.log('make this one blue')") }));
  const head = { pos: [0, 1.5, 1.9], rot: [0, 0, 0, 1] };
  send({ event: 'speech', audio_b64: wav(), peer_id: 1, at_ms: 7, pointing_at: 'ball', head });
  assert.deepEqual(await transcript(), { event: 'transcript', text: 'make this one blue' });
  const { request } = JSON.parse((await call('lobby_next_request', { timeout_s: 1 })).content[0].text);
  assert.deepEqual(request, { text: 'make this one blue', peer_id: 1, at_ms: 7, pointing_at: 'ball', head, spoken: true });
});

test('without a transcriber the player is told what to set up, and the agent hears nothing', async () => {
  const { send, transcript, call } = await lobby();
  send({ event: 'speech', audio_b64: wav(), peer_id: 0, at_ms: 7 });
  const { error } = await transcript();
  assert.equal(error.code, 'stt_not_configured');
  assert.match(error.message, /--stt-cmd, --stt-url or --stt-module/);
  assert.equal(JSON.parse((await call('lobby_next_request', { timeout_s: 0 })).content[0].text).request, null);
});

test('a bad recording is answered without starting anything', async () => {
  const ran = join(scripts, 'ran');
  const { send, transcript } = await lobby(createTranscriber({ cmd: fake(`fs.writeFileSync(${JSON.stringify(ran)}, '')`) }));
  send({ event: 'speech', audio_b64: Buffer.from('MZ evil').toString('base64') });
  assert.equal((await transcript()).error.code, 'invalid');
  assert.equal(existsSync(ran), false);
});

test('lobby_screenshot gives the agent an image and says what is not in it', async () => {
  const { ws, call, send } = await lobby();
  /** @type {any[]} */
  const asked = [];
  let ok = true;
  ws.on('message', (d) => {
    const { id, op, args } = JSON.parse(d.toString());
    if (op === undefined) return;
    asked.push([op, args]);
    send(ok
      ? { id, ok, result: { mime: 'image/jpeg', data_b64: '/9j/', width: args.width, height: args.width * 0.75, view: args.view } }
      : { id, ok, error: { code: 'limit', message: 'try again in a moment' } });
  });
  const shot = await call('lobby_screenshot', { view: 'top', width: 512 });
  assert.deepEqual(shot.content[0], { type: 'image', data: '/9j/', mimeType: 'image/jpeg' });
  assert.match(shot.content[1].text, /straight down.*512 x 384.*shared screens/);
  await call('lobby_screenshot');
  assert.deepEqual(asked, [['screenshot', { view: 'top', width: 512 }], ['screenshot', { view: 'player', width: 768 }]]);
  assert.equal((await call('lobby_screenshot', { width: 4000 })).isError, true);
  assert.equal(asked.length, 2);
  ok = false;
  const refused = await call('lobby_screenshot');
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'limit: try again in a moment');
});
