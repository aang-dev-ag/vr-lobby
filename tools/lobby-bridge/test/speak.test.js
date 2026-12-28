import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSpeaker, MAX_SPOKEN_CHARS, MAX_VOICE_WAITING, spokenText } from '../src/speak.js';

const NODE = JSON.stringify(process.execPath).replaceAll('\\\\', '\\');
const FAKE = fileURLToPath(new URL('./fixtures/fake-tts.js', import.meta.url));
const cmd = (mode = '') => `${NODE} "${FAKE}" {file} ${mode}`;
const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('lobby-voice-'));

test('what is spoken is the words, without markup or addresses', () => {
  assert.equal(spokenText('  **Done.** I put a `ball` on the [table](https://example.com/x) \n\n see https://example.com/y  '), 'Done. I put a ball on the table see');
  assert.equal(spokenText('```js\nlet a = 1;\n```\nThat is the script.'), 'That is the script.');
  assert.equal(spokenText('a\u001b[2Jb'), 'a [2Jb');
  assert.equal(spokenText('x'.repeat(5000)).length, MAX_SPOKEN_CHARS);
  assert.equal(spokenText(7), '');
});

test('settings that make no sense are refused at the start', () => {
  for (const [opts, message] of /** @type {Array<[object, RegExp]>} */ ([
    [{ cmd: 'x {file}', url: 'http://127.0.0.1:1/' }, /only one of --tts-cmd and --tts-url/],
    [{ cmd: 'piper --out' }, /--tts-cmd needs \{file\} where the name of the sound file/],
    [{ cmd: 'x {file}', voice: 'amy' }, /go with --tts-url/],
    [{ url: 'ftp://example.com/' }, /http:\/\/ or https:\/\//],
    [{ url: 'http://me:secret@example.com/' }, /must not contain a password/],
    [{ url: 'speech' }, /needs an address/],
  ])) {
    assert.throws(() => createSpeaker(opts), message);
  }
  const none = createSpeaker();
  assert.deepEqual([none.available, none.about], [false, null]);
});

test('--tts-cmd: the words go in, a sound comes out, and nothing is left behind', async () => {
  const speaker = createSpeaker({ cmd: cmd() });
  assert.match(String(speaker.about), /spoken by .* on this computer/);
  const sound = await speaker.speak('Hello **there**, player');
  assert.equal(sound?.mime, 'audio/wav');
  // Three words, a tenth of a second each at 8 kHz, 16 bit.
  assert.equal(sound?.audio.length, 44 + 3 * 800 * 2);
  assert.equal(await speaker.speak('   '), null);
  await speaker.close();
  assert.equal(await speaker.speak('too late'), null);
  assert.deepEqual(leftovers(), []);
});

test('--tts-cmd: a failure and a file that is no sound are logged, never thrown', async () => {
  /** @type {string[]} */
  const lines = [];
  const log = (/** @type {string} */ line) => lines.push(line);
  assert.equal(await createSpeaker({ cmd: cmd('--fail'), log }).speak('hello'), null);
  assert.equal(await createSpeaker({ cmd: cmd('--junk'), log }).speak('hello'), null);
  assert.equal(await createSpeaker({ cmd: 'no-such-program-here {file}', log }).speak('hello'), null);
  assert.match(lines.join('\n'), /Voice command says: no voice model/);
  assert.match(lines.join('\n'), /It could not be spoken: the command ended with code 3/);
  assert.match(lines.join('\n'), /not a WAV, MP3 or Ogg sound/);
  assert.match(lines.join('\n'), /could not start "no-such-program-here"/);
  assert.deepEqual(leftovers(), []);
});

test('things said wait their turn, and with too many the oldest that waits is left unsaid', async () => {
  const speaker = createSpeaker({ cmd: cmd() });
  const all = await Promise.all(Array.from({ length: MAX_VOICE_WAITING + 2 }, (_, i) => speaker.speak('word '.repeat(i + 1))));
  const lengths = all.map((sound) => (sound ? (sound.audio.length - 44) / 1600 : null));
  // The first was already running when the rest came; of those, the oldest gave way.
  assert.equal(lengths.filter((n) => n === null).length, 1);
  assert.equal(lengths.at(-1), MAX_VOICE_WAITING + 2);
  await speaker.close();
});

test('--tts-url: the words are posted with model, voice and key, and the sound is checked', async () => {
  /** @type {any[]} */
  const got = [];
  const wav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), Buffer.alloc(40)]);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      got.push({ auth: req.headers.authorization, type: req.headers['content-type'], ...JSON.parse(body) });
      if (req.url === '/junk') return res.end('<html>');
      if (req.url === '/busy') return res.writeHead(503).end();
      res.end(wav);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const at = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  /** @type {string[]} */
  const lines = [];
  const log = (/** @type {string} */ line) => lines.push(line);
  try {
    const speaker = createSpeaker({ url: `${at}/v1/audio/speech`, model: 'tts-1', voice: 'amy', key: 'sk-test', log });
    assert.equal(speaker.about, `What agents say is sent to ${at} to be spoken.`);
    assert.deepEqual(await speaker.speak('Hello'), { audio: wav, mime: 'audio/wav' });
    assert.deepEqual(got[0], { auth: 'Bearer sk-test', type: 'application/json', input: 'Hello', response_format: 'wav', model: 'tts-1', voice: 'amy' });
    assert.equal(await createSpeaker({ url: `${at}/junk`, log }).speak('Hello'), null);
    assert.equal(await createSpeaker({ url: `${at}/busy`, log }).speak('Hello'), null);
    assert.equal(got[1].auth, undefined);
    assert.match(lines.join('\n'), /not a WAV, MP3 or Ogg sound/);
    assert.match(lines.join('\n'), /the server answered 503/);
    // The key is in no line.
    assert.doesNotMatch(lines.join('\n') + speaker.about, /sk-test/);
  } finally {
    server.close();
  }
});
