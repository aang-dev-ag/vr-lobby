/**
 * The sound of a screen that the bridge forwards, heard from the left and right edges of that screen
 * (docs/SCREEN-AUDIO-ARCHITECTURE.md §1). It plays through the room's one `AudioContext`, whose
 * listener the voices already move; it is another computer's sound, so a game here does not silence it.
 */
import * as THREE from 'three';
import { DUCK_GAIN, fade } from './pcSound.ts';
import { peakOf } from './screenSoundSend.ts';
import { zoneOutput } from './zoneBus.ts';

/** Where a screen stands, as far as its sound goes: a `VirtualScreen` is one. */
export interface SoundingScreen {
  readonly group: { position: THREE.Vector3; quaternion: THREE.Quaternion };
  readonly widthM: number;
}

/** How far out of the screen's middle the two speakers sit, as a share of half its width. */
const SPREAD = 0.8;
/** Heard at full level from about where a player sits. */
const FULL_WITHIN_M = 2;
/** Each of two speakers, so that what both say is as loud as one. */
const EACH = Math.SQRT1_2;

interface Sounding {
  track: MediaStreamTrack;
  sink: HTMLAudioElement;
  nodes: AudioNode[];
  meter: AnalyserNode;
  /** Low while what it carries would be heard twice (audio/pcSound.ts). */
  duck: GainNode;
  cut: boolean;
  speakers: [PannerNode, PannerNode];
  gains: GainNode[];
  /** The player's own loudness the gains were last sent towards. */
  level: number;
  /** Position, turn and width the speakers were last put by. */
  at: Float64Array;
}

export class ScreenSound {
  private readonly playing = new Map<string, Sounding>();
  /** The track last asked for, by id: one that waits for the context gives up when it changes. */
  private readonly wanted = new Map<string, MediaStreamTrack>();
  private readonly tmp = new THREE.Vector3();
  private readonly samples = new Float32Array(2048);
  private ducked: string | null = null;

  constructor(
    private readonly context: () => Promise<AudioContext>,
    /** What this player has that screen's sound multiplied by (audio/soundLevels.ts). */
    private readonly levelOf: (id: string) => number = () => 1,
  ) {}

  /** Whether that screen's sound is one of those heard here. */
  has(id: string): boolean {
    return this.wanted.has(id);
  }

  /** Exactly these are heard. */
  set(tracks: ReadonlyMap<string, MediaStreamTrack>): void {
    for (const id of this.wanted.keys()) if (!tracks.has(id)) this.remove(id);
    for (const [id, track] of tracks) {
      if (this.wanted.get(id) === track) continue;
      this.remove(id);
      this.wanted.set(id, track);
      void this.add(id, track).catch((err: unknown) => console.warn('[vr-lobby] a screen cannot be heard:', err));
    }
  }

  /** The loudest of what arrives now, of those asked for. */
  peak(of: (id: string) => boolean = () => true): number {
    let peak = 0;
    for (const [id, { meter }] of this.playing) if (of(id)) peak = Math.max(peak, peakOf(meter, this.samples));
    return peak;
  }

  /** Exactly that one is low, gently; none with null. */
  duck(silent: string | null): void {
    this.ducked = silent;
    for (const [id, sounding] of this.playing) {
      const cut = id === silent;
      if (cut === sounding.cut) continue;
      sounding.cut = cut;
      fade(sounding.duck.gain, cut, sounding.duck.context.currentTime);
    }
  }

  /** Every frame: the speakers follow their screens. */
  follow(screenOf: (id: string) => SoundingScreen | null): void {
    for (const [id, sounding] of this.playing) {
      const { speakers, at, gains } = sounding;
      const level = this.levelOf(id);
      if (level !== sounding.level) {
        sounding.level = level;
        for (const gain of gains) gain.gain.setTargetAtTime(EACH * level, gain.context.currentTime, 0.02);
      }
      const screen = screenOf(id);
      if (!screen) continue;
      const { position, quaternion } = screen.group;
      const now = [position.x, position.y, position.z, quaternion.x, quaternion.y, quaternion.z, quaternion.w, screen.widthM];
      if (now.every((value, i) => Math.abs(value - at[i]) < 1e-3)) continue;
      at.set(now);
      speakers.forEach((speaker, side) => {
        this.tmp.set((side === 0 ? -0.5 : 0.5) * screen.widthM * SPREAD, 0, 0.02);
        this.tmp.applyQuaternion(quaternion).add(position);
        speaker.positionX.value = this.tmp.x;
        speaker.positionY.value = this.tmp.y;
        speaker.positionZ.value = this.tmp.z;
      });
    }
  }

  private async add(id: string, track: MediaStreamTrack): Promise<void> {
    const ctx = await this.context();
    if (this.wanted.get(id) !== track) return;
    const stream = new MediaStream([track]);
    // Chromium pulls WebRTC audio into WebAudio only while an element plays it (crbug/933677).
    const sink = document.createElement('audio');
    sink.muted = true;
    sink.autoplay = true;
    sink.srcObject = stream;
    void sink.play()?.catch(() => {});

    const source = ctx.createMediaStreamSource(stream);
    // Sound of one channel goes to both speakers.
    const both = ctx.createGain();
    both.channelCount = 2;
    both.channelCountMode = 'explicit';
    const split = ctx.createChannelSplitter(2);
    const cut = id === this.ducked;
    const duck = ctx.createGain();
    duck.gain.value = cut ? DUCK_GAIN : 1;
    source.connect(duck);
    duck.connect(both);
    both.connect(split);
    const meter = ctx.createAnalyser();
    meter.fftSize = this.samples.length;
    source.connect(meter);
    const nodes: AudioNode[] = [source, duck, both, split, meter];
    const level = this.levelOf(id);
    const gains: GainNode[] = [];
    const speaker = (side: number): PannerNode => {
      const gain = ctx.createGain();
      gain.gain.value = EACH * level;
      gains.push(gain);
      const panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = FULL_WITHIN_M;
      split.connect(gain, side);
      gain.connect(panner);
      panner.connect(zoneOutput(ctx, 'screens'));
      nodes.push(gain, panner);
      return panner;
    };
    this.playing.set(id, { track, sink, nodes, meter, duck, cut, speakers: [speaker(0), speaker(1)], gains, level, at: new Float64Array(8).fill(Number.NaN) });
  }

  private remove(id: string): void {
    this.wanted.delete(id);
    const entry = this.playing.get(id);
    if (!entry) return;
    this.playing.delete(id);
    for (const node of entry.nodes) node.disconnect();
    entry.sink.pause();
    entry.sink.srcObject = null;
  }
}
