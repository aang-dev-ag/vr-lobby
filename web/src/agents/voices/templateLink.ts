/**
 * Types for saving, testing, and deleting custom voice-cloning templates on a writable TTS server
 * behind the player's bridge.
 */
export interface VoiceTemplateTarget {
  /** Bridge endpoint id (e.g. `guppi-tts` or `mac-bridge/guppi-tts`). */
  id: string;
  voices: string[];
  maxSeconds: number;
}

export interface VoiceTemplateSaved {
  voice: string;
  durationSeconds: number;
  sampleRate: number;
  voices: string[];
}

export interface VoiceTemplateAccess {
  /** Writable voice servers currently reachable through the bridge. */
  listTargets(): Promise<VoiceTemplateTarget[]>;
  /** Saves a mono WAV (base64) and its exact transcript as a voice template. */
  save(targetId: string, name: string, transcript: string, wavB64: string): Promise<VoiceTemplateSaved>;
  /** Removes a voice template and returns the server's remaining voice names. */
  remove(targetId: string, name: string): Promise<string[]>;
  /** Synthesizes a short test clip using the named voice on that server. */
  sample(targetId: string, voice: string, text: string): Promise<Uint8Array>;
  /** Optional speech-to-text helper to auto-fill the transcript from a 16 kHz clip. */
  transcribe?: ((samples16k: Float32Array) => Promise<string>) | undefined;
}
