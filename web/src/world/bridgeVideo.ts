/**
 * Watching a screen that the lobby bridge forwards (the `video.*` frames of protocol/bridge-v2.md): the
 * page asks for a source, the bridge offers, the page answers, and the picture arrives over WebRTC from
 * this computer. One connection for each source that is watched. The frames are read tolerantly: a bad one does nothing.
 */
import type { PageMessage, StreamState, VideoSource } from './bridgeV2.ts';

export interface VideoPicture {
  stream: MediaStream;
  track: MediaStreamTrack;
  source: VideoSource;
  /** What the computer plays, where the bridge forwards it. */
  audio?: MediaStreamTrack;
  /** `audio` is another computer's, to be played here too. Otherwise it is this PC's, which plays it itself. */
  audioHere?: boolean;
  /** `audio` is this PC's, which was asked not to play it: it is heard from the screen (audio/lobbyOutput.ts). */
  audioRoom?: boolean;
}

export interface BridgeVideoState {
  /** What the bridge can show; empty when it forwards nothing. */
  sources: readonly VideoSource[];
  /** The sources the player chose, while they start or play, in the order they were chosen. */
  wanted: readonly string[];
  /** The pictures of those that have one. */
  pictures: readonly VideoPicture[];
  /** Why the last one ended, when it was not the player's doing. */
  problem?: string;
  /** The bridge presses single keys (`video.keyboard` with `key`); the legacy one does not. */
  keys?: boolean;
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
  /** Shows one more source. False without a bridge or for an id it did not name. */
  start(sourceId: string): boolean;
  /** Ends one, or all of them. */
  stop(sourceId?: string): void;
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
      keyboard: item.keyboard === true,
    });
  }
  return sources;
}

export function createBridgeVideo(opts: BridgeVideoOptions): BridgeVideo {
  const createPeer = opts.createPeer ?? (() => new RTCPeerConnection());
  let state: BridgeVideoState = { sources: [], wanted: [], pictures: [] };
  const peers = new Map<string, RTCPeerConnection>();

  const set = (next: Partial<BridgeVideoState>): void => {
    const { problem: _, ...rest } = state;
    state = { ...rest, ...next };
    opts.onChange(state);
  };

  const close = (sourceId: string): void => {
    const old = peers.get(sourceId);
    if (!old) return;
    peers.delete(sourceId);
    old.ontrack = null;
    old.onconnectionstatechange = null;
    old.close();
  };

  /** The state without one of the sources. */
  const without = (sourceId: string): Pick<BridgeVideoState, 'wanted' | 'pictures'> => ({
    wanted: state.wanted.filter((id) => id !== sourceId),
    pictures: state.pictures.filter((p) => p.source.id !== sourceId),
  });

  /** Ends one because it cannot go on. */
  const fail = (sourceId: string, problem: string): void => {
    close(sourceId);
    opts.send({ type: 'video.stop', source_id: sourceId });
    set({ ...without(sourceId), problem });
  };

  const answer = async (sourceId: string, sdp: string): Promise<void> => {
    close(sourceId);
    const pc = createPeer();
    peers.set(sourceId, pc);
    const current = (): boolean => peers.get(sourceId) === pc;
    pc.ontrack = (ev) => {
      if (!current()) return;
      // A screen is to be seen as it is now; a jitter buffer only adds delay on this computer.
      Object.assign(ev.receiver, { playoutDelayHint: 0 });
      try {
        ev.track.contentHint = 'detail';
      } catch {
        // read-only on some engines
      }
      const source = state.sources.find((s) => s.id === sourceId);
      if (!source) return;
      const picture = { stream: new MediaStream([ev.track]), track: ev.track, source };
      set({ pictures: [...without(sourceId).pictures, picture] });
    };
    pc.onconnectionstatechange = () => {
      if (current() && pc.connectionState === 'failed') fail(sourceId, 'The video link to the bridge failed.');
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      if (!current()) return;
      opts.send({ type: 'video.answer', source_id: sourceId, sdp: pc.localDescription?.sdp ?? '' });
    } catch (err) {
      console.warn('[vr-lobby] the video offer could not be answered:', err);
      if (current()) fail(sourceId, 'This browser could not show the video.');
    }
  };

  const stopOne = (sourceId: string): void => {
    close(sourceId);
    opts.send({ type: 'video.stop', source_id: sourceId });
    set(without(sourceId));
  };

  return {
    get state() {
      return state;
    },

    frame(msg) {
      if (msg.type === 'video.sources') {
        const sources = readVideoSources(msg.sources);
        const named = (id: string): boolean => sources.some((s) => s.id === id);
        // One that plays may have been taken out of the bridge's configuration.
        for (const id of state.wanted) if (!named(id)) close(id);
        set({ sources, wanted: state.wanted.filter(named), pictures: state.pictures.filter((p) => named(p.source.id)) });
        return;
      }
      const id = msg.source_id;
      if (typeof id !== 'string') return;
      if (msg.type === 'video.offer') {
        if (state.wanted.includes(id) && typeof msg.sdp === 'string') void answer(id, msg.sdp);
        else opts.send({ type: 'video.stop', source_id: id });
        return;
      }
      if (msg.type !== 'video.state' || !STATES.includes(msg.state as StreamState)) return;
      const next = msg.state as StreamState;
      const sources = state.sources.map((s) => (s.id === id ? { ...s, state: next } : s));
      const watched = state.wanted.includes(id);
      if (watched && next === 'error') {
        close(id);
        set({ sources, ...without(id), problem: line(msg.detail, 300) || 'The video source failed.' });
      } else if (watched && next === 'idle' && peers.has(id)) {
        // Stopped from elsewhere: the tray or the command line.
        close(id);
        set({ sources, ...without(id) });
      } else set({ sources });
    },

    start(sourceId) {
      if (!state.sources.some((s) => s.id === sourceId)) return false;
      if (state.wanted.includes(sourceId)) return true;
      if (!opts.send({ type: 'video.start', source_id: sourceId })) return false;
      set({ wanted: [...state.wanted, sourceId] });
      return true;
    },

    stop(sourceId) {
      for (const id of sourceId === undefined ? state.wanted : [sourceId]) {
        if (state.wanted.includes(id)) stopOne(id);
      }
    },

    reset() {
      for (const id of [...peers.keys()]) close(id);
      if (state.sources.length === 0 && state.wanted.length === 0 && state.problem === undefined) return;
      set({ sources: [], wanted: [], pictures: [] });
    },
  };
}
