import type { Cue } from './program.ts';

/** How loud the whole show is, before the limiter that keeps many at once from clipping. */
const LEVEL = 1.5;
/**
 * A burst is heard a little after it is seen, as outdoors, but only a third as late as the distance would make it:
 * at the true delay of half a second the show sounded far away (the players, after the first show).
 */
const SPEED_OF_SOUND = 343 * 3;
/** More sounds than this at once are not told apart, and each costs the audio thread. */
const MOST_AT_ONCE = 40;

function noise(ctx: AudioContext, seconds: number, every: number): AudioBuffer {
  const buffer = ctx.createBuffer(1, Math.round(ctx.sampleRate * seconds), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // `every` 1: hiss. More: single clicks with silence between, which is what crackle is.
  for (let i = 0; i < data.length; i++) data[i] = every <= 1 || Math.random() * every < 1 ? Math.random() * 2 - 1 : 0;
  return buffer;
}

/**
 * The sound of the show, made here from noise: nothing is downloaded. Each sound comes from where its shell is,
 * and arrives as late as the distance makes it.
 */
export class ShowSound {
  private readonly out: GainNode;
  private readonly hiss: AudioBuffer;
  private readonly clicks: AudioBuffer;
  private playing = 0;

  constructor(private readonly ctx: AudioContext, destination?: AudioNode) {
    this.out = ctx.createGain();
    this.out.gain.value = LEVEL;
    // Loud, and never past full scale: what goes over is pressed down fast, as a limiter does.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -9;
    limiter.knee.value = 6;
    limiter.ratio.value = 16;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.18;
    const ceiling = ctx.createGain();
    ceiling.gain.value = 0.8;
    this.out.connect(limiter).connect(ceiling).connect(destination ?? ctx.destination);
    this.hiss = noise(ctx, 2.5, 1);
    this.clicks = noise(ctx, 1.5, 260);
  }

  /** Plays `cue`, which is `inSec` from now where it happens (less than zero: it has happened). */
  play(cue: Cue, inSec: number): void {
    const late = inSec + Math.hypot(cue.x, cue.y, cue.z) / SPEED_OF_SOUND;
    if (late < -0.05 || this.ctx.state !== 'running' || this.playing >= MOST_AT_ONCE) return;
    const at = this.ctx.currentTime + Math.max(0, late);
    switch (cue.kind) {
      case 'boom':
        // The crack of the shell breaking, its body, and the rumble after it.
        this.burst(cue, at, 3200, 0.55 + 0.3 * cue.power, 0.09, 'bandpass');
        this.burst(cue, at, 500 + 700 * (1 - cue.power), 0.8 + 0.4 * cue.power, 0.6 + cue.power * 0.9, 'lowpass');
        this.burst(cue, at + 0.05, 140, 0.7 * cue.power, 1.2 + cue.power * 1.2, 'lowpass');
        this.thump(cue, at, 0.5 + 0.5 * cue.power);
        break;
      case 'salute':
        this.burst(cue, at, 4000, 1.1, 0.07, 'bandpass');
        this.burst(cue, at, 2200, 1.2, 0.45, 'lowpass');
        this.thump(cue, at, 0.8);
        break;
      case 'launch':
        this.burst(cue, at, 300, 0.5 * cue.power, 0.22, 'lowpass');
        this.burst(cue, at, 900, 0.16 * cue.power, 0.5, 'bandpass');
        break;
      case 'whistle':
        this.whistle(cue, at, cue.seconds ?? 2);
        break;
      case 'crackle':
        this.voice(cue, this.clicks, at, 1.4, 2600, 'highpass', (gain) => {
          gain.setValueAtTime(0.9, at);
          gain.linearRampToValueAtTime(0, at + 1.4);
        });
        break;
      case 'fizz': {
        const seconds = cue.seconds ?? 4;
        this.voice(cue, this.hiss, at, seconds, 5200, 'highpass', (gain) => {
          gain.setValueAtTime(0, at);
          gain.linearRampToValueAtTime(0.09, at + 0.6);
          gain.setValueAtTime(0.09, at + seconds - 0.8);
          gain.linearRampToValueAtTime(0, at + seconds);
        }, true);
        break;
      }
    }
  }

  /** A burst of noise that dies away. */
  private burst(cue: Cue, at: number, hz: number, level: number, seconds: number, filter: BiquadFilterType): void {
    this.voice(cue, this.hiss, at, seconds, hz, filter, (gain) => {
      gain.setValueAtTime(0, at);
      gain.linearRampToValueAtTime(level, at + 0.006);
      gain.exponentialRampToValueAtTime(0.0005, at + seconds);
    });
  }

  private voice(cue: Cue, buffer: AudioBuffer, at: number, seconds: number, hz: number, filter: BiquadFilterType, shape: (gain: AudioParam) => void, loop = false): void {
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = loop;
    // No two alike, from the one stretch of noise.
    src.playbackRate.value = 0.7 + Math.random() * 0.6;
    const tone = this.ctx.createBiquadFilter();
    tone.type = filter;
    tone.frequency.value = hz;
    const gain = this.ctx.createGain();
    shape(gain.gain);
    src.connect(tone).connect(gain);
    this.place(gain, cue, src);
    src.start(at, loop ? 0 : Math.random() * Math.max(0, buffer.duration - seconds - 0.1));
    src.stop(at + seconds + 0.05);
  }

  /** The low thud felt more than heard. */
  private thump(cue: Cue, at: number, level: number): void {
    const osc = this.ctx.createOscillator();
    osc.frequency.setValueAtTime(75, at);
    osc.frequency.exponentialRampToValueAtTime(32, at + 0.4);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(level, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0005, at + 0.45);
    osc.connect(gain);
    this.place(gain, cue, osc);
    osc.start(at);
    osc.stop(at + 0.5);
  }

  /**
   * The scream of a whistling rocket on its way up: a piercing tone that slides, rising or falling, and
   * warbles faster and faster as the rocket spins.
   */
  private whistle(cue: Cue, at: number, seconds: number): void {
    const rising = Math.random() < 0.5;
    const from = rising ? 1500 + Math.random() * 500 : 3300 + Math.random() * 600;
    const to = rising ? 3400 + Math.random() * 700 : 1500 + Math.random() * 400;
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(from, at);
    osc.frequency.exponentialRampToValueAtTime(to, at + seconds);
    const warble = this.ctx.createOscillator();
    warble.frequency.setValueAtTime(9, at);
    warble.frequency.linearRampToValueAtTime(34, at + seconds);
    const depth = this.ctx.createGain();
    depth.gain.value = 180;
    warble.connect(depth).connect(osc.frequency);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.16 * cue.power, at + 0.12);
    gain.gain.setValueAtTime(0.16 * cue.power, at + seconds * 0.8);
    gain.gain.linearRampToValueAtTime(0, at + seconds);
    osc.connect(gain);
    this.place(gain, cue, osc);
    warble.start(at);
    warble.stop(at + seconds);
    osc.start(at);
    osc.stop(at + seconds);
  }

  /** Puts a sound where its shell is: it is heard from that side, and no quieter for being far. */
  private place(from: AudioNode, cue: Cue, src: AudioScheduledSourceNode): void {
    const panner = this.ctx.createPanner();
    panner.panningModel = 'equalpower';
    panner.rolloffFactor = 0;
    panner.positionX.value = cue.x;
    panner.positionY.value = cue.y;
    panner.positionZ.value = cue.z;
    from.connect(panner).connect(this.out);
    this.playing += 1;
    src.onended = () => {
      this.playing -= 1;
      panner.disconnect();
    };
  }

  /** Quiet at once: what is sounding fades, and what was still to come is not heard. */
  stop(): void {
    const now = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(now);
    this.out.gain.setTargetAtTime(0, now, 0.08);
    setTimeout(() => this.out.disconnect(), 600);
  }
}
