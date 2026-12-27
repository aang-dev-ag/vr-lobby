#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createTranscriber } from '../src/transcribe.js';

const HELP = `Sends a recording to a speech server the way the lobby bridge does, and prints what it wrote down.

  node bin/stt-check.js <address> <file.wav> [--stt-model <name>]

  <address>   What you would give the bridge as --stt-url, such as http://192.168.1.20:8090/inference
  <file.wav>  Somebody speaking for at most 30 s, as 16 kHz mono 16-bit PCM. On a Mac:
                say -o check.aiff "put a red ball here"
                afconvert -f WAVE -d LEI16@16000 -c 1 check.aiff check.wav

A key is taken from the environment variable LOBBY_STT_KEY, as by the bridge.
`;

/**
 * The samples of a WAV behind the plain header the page writes; other programs add chunks of their own.
 * @param {Buffer} wav
 */
function plainWav(wav) {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') throw new Error('That is not a WAV file');
  /** @type {Buffer | undefined} */
  let fmt;
  /** @type {Buffer | undefined} */
  let data;
  for (let at = 12; at + 8 <= wav.length; ) {
    const size = wav.readUInt32LE(at + 4);
    const body = wav.subarray(at + 8, Math.min(at + 8 + size, wav.length));
    const id = wav.toString('latin1', at, at + 4);
    if (id === 'fmt ') fmt = body;
    if (id === 'data') data = body;
    at += 8 + size + (size % 2);
  }
  if (!fmt || fmt.length < 16 || !data) throw new Error('That WAV file has no samples');
  const [format, channels, rate, bits] = [fmt.readUInt16LE(0), fmt.readUInt16LE(2), fmt.readUInt32LE(4), fmt.readUInt16LE(14)];
  if (format !== 1 || channels !== 1 || rate !== 16_000 || bits !== 16) {
    throw new Error(`The recording has to be 16 kHz mono 16-bit PCM; this one is ${rate} Hz, ${channels} channel(s), ${bits} bits, format ${format}. See --help for how to convert it`);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  fmt.copy(header, 20, 0, 16);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { 'stt-model': { type: 'string' }, help: { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  if (values.help || positionals.length !== 2) return void process.stderr.write(HELP);
  const [url, file] = positionals;
  const log = (/** @type {string} */ line) => void process.stderr.write(`${line}\n`);
  const transcriber = createTranscriber({ url, model: values['stt-model'], key: process.env.LOBBY_STT_KEY || undefined, log });
  log(String(transcriber.about));
  const startMs = Date.now();
  const text = await transcriber.transcribe(plainWav(readFileSync(file)).toString('base64'));
  log(`Written down in ${((Date.now() - startMs) / 1000).toFixed(1)} s:`);
  process.stdout.write(`${text}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
