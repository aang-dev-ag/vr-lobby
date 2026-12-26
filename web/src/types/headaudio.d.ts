declare module '@met4citizen/headaudio/modules/headaudio.mjs' {
  export interface HeadAudioOptions {
    visemeMinMs?: number;
    visemeRampMs?: number;
    visemeEasingSharpness?: number;
    visemeMaxs?: number[];
    processorOptions?: {
      frameEventsEnabled?: boolean;
      vadEventsEnabled?: boolean;
      featureEventsEnabled?: boolean;
      visemeEventsEnabled?: boolean;
    };
    parameterData?: {
      vadMode?: number;
      vadGateActiveDb?: number;
      vadGateActiveMs?: number;
      vadGateInactiveDb?: number;
      vadGateInactiveMs?: number;
      silMode?: number;
      silCalibrationWindowSec?: number;
      silSensitivity?: number;
      speakerMeanHz?: number;
    };
  }

  export class HeadAudio extends AudioWorkletNode {
    constructor(audioCtx: AudioContext, options?: HeadAudioOptions | null);
    onvalue: ((key: string, value: number) => void) | null;
    onstarted: ((data: { event: 'start'; t: number }) => void) | null;
    onended: ((data: { event: 'end'; t: number }) => void) | null;
    onviseme: ((data: { event: 'viseme'; viseme: number; t: number; d: number }) => void) | null;
    onvad: ((data: { event: 'vad'; active: number; inactive: number; db: number; t: number }) => void) | null;
    loadModel(url: string, reset?: boolean): Promise<void>;
    update(dtMs: number): void;
    start(): void;
    stop(): void;
    resetAll(): void;
    resetTimer(): void;
  }
}
