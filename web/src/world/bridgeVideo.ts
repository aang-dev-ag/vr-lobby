/**
 * Watching a screen that the lobby bridge forwards (the `video.*` frames of protocol/bridge-v2.md): the
 * page asks for a source, the bridge offers, the page answers, and the picture arrives over WebRTC from
 * this computer, with the source's sound as a second track if the bridge has it. One source at a time. The
 * frames are read tolerantly: a bad one does nothing.
 */
import { stereoOpus } from '../audio/stereoSdp.ts';
import type { PageMessage, StreamState, VideoSource } from './bridgeV2.ts';

export interface VideoPicture {
  stream: MediaStream;
  track: MediaStreamTrack;
  source: VideoSource;
  /** The sound of the computer that is shown: stereo. Absent from a bridge or a source without it. */
  sound?: MediaStreamTrack;
}

export interface BridgeVideoState {
  /** What the bridge can show; empty when it forwards nothing. */
  sources: readonly VideoSource[];
  /** The source the player chose, while it starts or plays. */
  wanted: string | null;
  /** Its picture, once there is one. */
  picture: VideoPicture | null;
  /** Why the last one ended, when it was not the player's doing. */
  problem?: string;
}

export interface BridgeVideoOptions {
  /** False when there is no bridge to tell. */
  send: (msg: PageMessage) => boolean;
  onChange: (state: BridgeVideoState) => void;
  /** For tests. */
  createPeer?: () => RTCPeerConnection;
}

export interface BridgeVideo {
  readonly state: BridgeVideoState;
  /** Takes a `video.sources`, `video.offer` or `video.state` frame. */
  frame(msg: Record<string, unknown>): void;
  /** Ends the one that plays, if any. False without a bridge or for an id it did not name. */
  start(sourceId: string): boolean;
  stop(): void;
  /** The bridge is gone, and everything it forwarded with it. */
  reset(): void;
}

const MAX_SOURCES = 16;
const STATES: readonly StreamState[] = ['idle', 'starting', 'live', 'error'];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const size = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(16384, Math.floor(v)) : 0);

const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\p{C}+/gu, ' ').trim().slice(0, max) : '');

export function readVideoSources(raw: unknown): VideoSource[] {
  if (!Array.isArray(raw)) return [];
  const sources: VideoSource[] = [];
  for (const item of raw) {
    if (sources.length >= MAX_SOURCES) break;
    if (!isObject(item) || typeof item.id !== 'string' || !item.id || item.id.length > 64) continue;
    if (sources.some((s) => s.id === item.id)) continue;
    sources.push({
      id: item.id,
      label: line(item.label, 80) || item.id,
      width: size(item.width),
      height: size(item.height),
      fps: size(item.fps),
      state: STATES.includes(item.state as StreamState) ? (item.state as StreamState) : 'idle',
      pointer: item.pointer === true,
      audio: item.audio === true,
    });
  }
  return sources;
}

export function createBridgeVideo(opts: BridgeVideoOptions): BridgeVideo {
  const createPeer = opts.createPeer ?? (() => new RTCPeerConnection());
  let state: BridgeVideoState = { sources: [], wanted: null, picture: null };
  let peer: RTCPeerConnection | null = null;

  const set = (next: Partial<BridgeVideoState>): void => {
    const { problem: _, ...rest } = state;
    state = { ...rest, ...next };
    opts.onChange(state);
  };

  const close = (): void => {
    const old = peer;
    peer = null;
    if (!old) return;
    old.ontrack = null;
    old.onconnectionstatechange = null;
    old.close();
  };

  /** Ends the one that plays because it cannot go on. */
  const fail = (problem: string): void => {
    const id = state.wanted;
    close();
    if (id !== null) opts.send({ type: 'video.stop', source_id: id });
    set({ wanted: null, picture: null, problem });
  };

  const answer = async (sourceId: string, sdp: string): Promise<void> => {
    close();
    const pc = createPeer();
    peer = pc;
    let sound: MediaStreamTrack | undefined;
    pc.ontrack = (ev) => {
      if (peer !== pc) return;
      if (ev.track.kind === 'audio') {
        sound = ev.track;
        if (state.picture) set({ picture: { ...state.picture, sound } });
        return;
      }
      // A screen is to be seen as it is now; a jitter buffer only adds delay on this computer.
      Object.assign(ev.receiver, { playoutDelayHint: 0 });
      try {
        ev.track.contentHint = 'detail';
      } catch {
        // read-only on some engines
      }
      const source = state.sources.find((s) => s.id === sourceId);
      if (source) set({ picture: { stream: new MediaStream([ev.track]), track: ev.track, source, ...(sound ? { sound } : {}) } });
    };
    pc.onconnectionstatechange = () => {
      if (peer === pc && pc.connectionState === 'failed') fail('The video link to the bridge failed.');
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      // Without this the browser plays the sound as mono.
      const made = await pc.createAnswer();
      await pc.setLocalDescription({ type: 'answer', sdp: stereoOpus(made.sdp ?? '') });
      if (peer !== pc) return;
      opts.send({ type: 'video.answer', source_id: sourceId, sdp: pc.localDescription?.sdp ?? '' });
    } catch (err) {
      console.warn('[vr-lobby] the video offer could not be answered:', err);
      if (peer === pc) fail('This browser could not show the video.');
    }
  };

  return {
    get state() {
      return state;
    },

    frame(msg) {
      if (msg.type === 'video.sources') {
        const sources = readVideoSources(msg.sources);
        // The one that plays may have been taken out of the bridge's configuration.
        if (state.wanted !== null && !sources.some((s) => s.id === state.wanted)) {
          close();
          set({ sources, wanted: null, picture: null });
        } else set({ sources });
        return;
      }
      const id = msg.source_id;
      if (typeof id !== 'string') return;
      if (msg.type === 'video.offer') {
        if (id === state.wanted && typeof msg.sdp === 'string') void answer(id, msg.sdp);
        else opts.send({ type: 'video.stop', source_id: id });
        return;
      }
      if (msg.type !== 'video.state' || !STATES.includes(msg.state as StreamState)) return;
      const next = msg.state as StreamState;
      const sources = state.sources.map((s) => (s.id === id ? { ...s, state: next } : s));
      if (id === state.wanted && next === 'error') {
        close();
        set({ sources, wanted: null, picture: null, problem: line(msg.detail, 300) || 'The video source failed.' });
      } else if (id === state.wanted && next === 'idle' && peer) {
        // Stopped from elsewhere: the tray or the command line.
        close();
        set({ sources, wanted: null, picture: null });
      } else set({ sources });
    },

    start(sourceId) {
      if (!state.sources.some((s) => s.id === sourceId)) return false;
      const before = state.wanted;
      close();
      if (before !== null) opts.send({ type: 'video.stop', source_id: before });
      if (!opts.send({ type: 'video.start', source_id: sourceId, audio: true })) return false;
      set({ wanted: sourceId, picture: null });
      return true;
    },

    stop() {
      const id = state.wanted;
      if (id === null) return;
      close();
      opts.send({ type: 'video.stop', source_id: id });
      set({ wanted: null, picture: null });
    },

    reset() {
      close();
      if (state.sources.length === 0 && state.wanted === null && state.problem === undefined) return;
      set({ sources: [], wanted: null, picture: null });
    },
  };
}
