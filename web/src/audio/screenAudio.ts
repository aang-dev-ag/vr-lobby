import * as THREE from 'three';

/**
 * The sound of a shared screen, heard from the screen (docs/SCREEN-AUDIO-ARCHITECTURE.md §1): the left and
 * right channels come from two places near the screen's edges, so that what is on the left of the picture
 * sounds from there, and turning the head turns the sound with the room.
 */

/** How far out along the screen's width the two speakers stand: 1 would be its edges. */
const SPREAD = 0.8;
/** A little under the middle, where speech on a screen seems to come from. */
const HEIGHT_OFFSET_M = -0.05;
const IN_FRONT_M = 0.02;
/** Two speakers playing the same thing are as loud as one. */
const PER_SPEAKER = Math.SQRT1_2;

export interface SpeakerPlaces {
  left: THREE.Vector3;
  right: THREE.Vector3;
  /** The way the screen faces. */
  forward: THREE.Vector3;
}

/** Where the speakers of a screen `widthM` wide are, for a screen at `position` turned by `quaternion`. */
export function speakerPlaces(position: THREE.Vector3, quaternion: THREE.Quaternion, widthM: number): SpeakerPlaces {
  const at = (side: number): THREE.Vector3 =>
    new THREE.Vector3(side * 0.5 * widthM * SPREAD, HEIGHT_OFFSET_M, IN_FRONT_M).applyQuaternion(quaternion).add(position);
  return { left: at(-1), right: at(1), forward: new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion) };
}

interface Playing {
  track: MediaStreamTrack;
  sinkEl: HTMLAudioElement;
  nodes: AudioNode[];
  panners: [PannerNode, PannerNode];
  level: GainNode;
}

function place(panner: PannerNode, at: THREE.Vector3, forward: THREE.Vector3): void {
  if (panner.positionX) {
    panner.positionX.value = at.x;
    panner.positionY.value = at.y;
    panner.positionZ.value = at.z;
    panner.orientationX.value = forward.x;
    panner.orientationY.value = forward.y;
    panner.orientationZ.value = forward.z;
  } else {
    panner.setPosition(at.x, at.y, at.z);
    panner.setOrientation(forward.x, forward.y, forward.z);
  }
}

/**
 * One screen's two speakers. The listener is the voice engine's (`SpatialVoiceEngine.updateListener`), whose
 * AudioContext this plays in.
 */
export class ScreenSpeakers {
  private playing: Playing | null = null;
  private level = 0;
  private places: SpeakerPlaces | null = null;
  private placed = '';
  /** Counts attachments, so that one that was overtaken while it waited for the context gives up. */
  private turn = 0;

  constructor(private readonly context: () => Promise<AudioContext>) {}

  get active(): boolean {
    return this.playing !== null;
  }

  /** The sound to play, or none. */
  async attach(track: MediaStreamTrack | null): Promise<void> {
    if (track === (this.playing?.track ?? null)) return;
    const turn = ++this.turn;
    this.detach();
    if (!track) return;
    const ctx = await this.context();
    if (turn !== this.turn) return;

    const stream = new MediaStream([track]);
    // Chromium gives a WebRTC track's sound to WebAudio only while an element plays it too (crbug/933677).
    const sinkEl = document.createElement('audio');
    sinkEl.muted = true;
    sinkEl.autoplay = true;
    sinkEl.srcObject = stream;
    void sinkEl.play().catch(() => {});

    const source = ctx.createMediaStreamSource(stream);
    // A mono source is put on both speakers; a splitter alone would leave the right one silent.
    const stereo = ctx.createGain();
    stereo.channelCount = 2;
    stereo.channelCountMode = 'explicit';
    stereo.channelInterpretation = 'speakers';
    const split = ctx.createChannelSplitter(2);
    const level = ctx.createGain();
    level.gain.value = this.level;
    source.connect(stereo);
    stereo.connect(split);
    const nodes: AudioNode[] = [source, stereo, split, level];
    const panners = [0, 1].map((channel) => {
      const panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      // Full at a seat (2.3 m to one's own screen), a little less at the friend's screen (2.9 m).
      panner.refDistance = 2.2;
      panner.rolloffFactor = 0.8;
      panner.maxDistance = 25;
      // Quieter from behind the screen.
      panner.coneInnerAngle = 110;
      panner.coneOuterAngle = 180;
      panner.coneOuterGain = 0.55;
      const trim = ctx.createGain();
      trim.gain.value = PER_SPEAKER;
      split.connect(panner, channel);
      panner.connect(trim);
      trim.connect(level);
      nodes.push(panner, trim);
      return panner;
    }) as [PannerNode, PannerNode];
    level.connect(ctx.destination);
    this.playing = { track, sinkEl, nodes, panners, level };
    this.placed = '';
    if (this.places) this.setPlaces(this.places);
  }

  /** How loud: 0 is silent, 1 the sound as it was sent. */
  setLevel(level: number): void {
    this.level = level;
    const playing = this.playing;
    if (playing) playing.level.gain.setTargetAtTime(level, playing.level.context.currentTime, 0.03);
  }

  /** Where the screen is now. Cheap to call every frame: nothing happens until it moves. */
  setPlaces(places: SpeakerPlaces): void {
    this.places = places;
    if (!this.playing) return;
    const key = [places.left, places.right, places.forward].map((v) => v.toArray().map((n) => n.toFixed(3))).join();
    if (key === this.placed) return;
    this.placed = key;
    place(this.playing.panners[0], places.left, places.forward);
    place(this.playing.panners[1], places.right, places.forward);
  }

  private detach(): void {
    const playing = this.playing;
    this.playing = null;
    if (!playing) return;
    for (const node of playing.nodes) {
      try {
        node.disconnect();
      } catch {
        // already disconnected
      }
    }
    try {
      playing.sinkEl.pause();
      playing.sinkEl.srcObject = null;
    } catch {
      // ignore sink cleanup errors
    }
  }

  dispose(): void {
    this.turn++;
    this.detach();
  }
}
