// Writes the game's two sounds, sounds/drop.wav and sounds/catch.wav: `node make-sounds.mjs` in this folder.
// They are made from sines, with no chance in them, so a second run writes the same bytes and the hashes
// in main.js stay right. After changing a sound, put its new hash there (the test says which).
import { writeFileSync } from 'node:fs';

const RATE = 22_050;

/** A mono 16-bit WAV file of `seconds`, its samples from `at(t)` in -1 to 1. */
function wav(seconds, at) {
  const count = Math.round(seconds * RATE);
  const bytes = Buffer.alloc(44 + count * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(36 + count * 2, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); // PCM
  bytes.writeUInt16LE(1, 22); // one channel
  bytes.writeUInt32LE(RATE, 24);
  bytes.writeUInt32LE(RATE * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) {
    const sample = Math.max(-1, Math.min(1, at(i / RATE)));
    bytes.writeInt16LE(Math.round(sample * 32_767), 44 + i * 2);
  }
  return bytes;
}

const sine = (hz, t) => Math.sin(2 * Math.PI * hz * t);

// The button going down and a ball leaving the chute: a short knock that falls in pitch, with a click on top.
const drop = wav(0.14, (t) => {
  const knock = Math.sin(2 * Math.PI * (70 * t + (150 / 30) * (1 - Math.exp(-30 * t)))) * Math.exp(-28 * t);
  const click = sine(1900, t) * Math.exp(-220 * t);
  return 0.8 * knock + 0.35 * click;
});

// A ball in a bucket: two bright partials that ring out.
const caught = wav(0.32, (t) => (0.5 * sine(1318.5, t) + 0.3 * sine(1975.5, t) + 0.15 * sine(2637, t)) * Math.exp(-11 * t) * Math.min(1, t * 400));

writeFileSync(new URL('sounds/drop.wav', import.meta.url), drop);
writeFileSync(new URL('sounds/catch.wav', import.meta.url), caught);
