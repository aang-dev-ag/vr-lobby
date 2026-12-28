// Stands in for a speech program: reads the words from standard input and writes a WAV to the file it is
// given, a tenth of a second of tone for each word. `--fail` ends with an error; `--junk` writes no sound;
// `--as <voice>` speaks in a voice.
import { writeFileSync } from 'node:fs';

const [file, mode, voice] = process.argv.slice(2);
// The test runner starts every file under test/ once, also this one: there is nothing to do then.
if (!file) process.exit(0);
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (text += d));
process.stdin.on('end', () => {
  if (mode === '--fail') {
    console.error('no voice model');
    process.exit(3);
  }
  if (mode === '--junk') {
    writeFileSync(file, 'not a sound');
    return;
  }
  if (mode === '--said') writeFileSync(`${file}.said`, text);
  // With `--as <voice>` the voice shows in the sound: a thousand samples a second more for each letter of its name.
  const rate = 8000 + (mode === '--as' ? 1000 * (voice ?? '').length : 0);
  const samples = Math.round(rate * 0.1 * Math.max(1, text.trim().split(/\s+/).length));
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / rate)), 44 + i * 2);
  writeFileSync(file, wav);
});
