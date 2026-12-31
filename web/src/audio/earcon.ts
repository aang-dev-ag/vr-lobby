import { roomPlays } from '../ui/roomPlaying.ts';

const GAIN = 0.16;
const NOTE_SEC = 0.22;
const GAP_SEC = 0.09;

/**
 * A two-note chime, rising (listening: speak now) or falling (stopped). It is not in the voice track:
 * the friend's page is told (`world_talk`) and plays its own into `out`, the place of the speaker's
 * voice, so that it comes from them and fades with distance as their voice does.
 */
export function playEarcon(ctx: AudioContext | null, kind: 'start' | 'stop', out?: AudioNode | null, level = 1): void {
  if (ctx?.state !== 'running') return;
  // Both lobbies play it: it is left out of the friend's PC sound.
  roomPlays('a chime', (GAP_SEC + NOTE_SEC) * 1000);
  const notes = kind === 'start' ? [659.25, 987.77] : [783.99, 523.25]; // E5 B5, G5 C5
  notes.forEach((hz, i) => {
    const t = ctx.currentTime + i * GAP_SEC;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(hz, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(GAIN * level, t + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + NOTE_SEC);
    osc.connect(gain);
    gain.connect(out ?? ctx.destination);
    osc.onended = () => gain.disconnect();
    osc.start(t);
    osc.stop(t + NOTE_SEC);
  });
}
