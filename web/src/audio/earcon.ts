const GAIN = 0.05;
const LENGTH_SEC = 0.09;

/** A soft rising (listening) or falling (stopped) blip for this player only; the friend never hears it. */
export function playEarcon(ctx: AudioContext | null, kind: 'start' | 'stop'): void {
  if (ctx?.state !== 'running') return;
  const t = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const [from, to] = kind === 'start' ? [520, 780] : [620, 440];
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.linearRampToValueAtTime(to, t + LENGTH_SEC);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(GAIN, t + 0.015);
  gain.gain.linearRampToValueAtTime(0, t + LENGTH_SEC);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => gain.disconnect();
  osc.start(t);
  osc.stop(t + LENGTH_SEC);
}
