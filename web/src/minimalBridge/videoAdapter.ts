/**
 * Watching and controlling a screen through the Minimal Bridge (docs/MINIMAL-BRIDGE-PLAN.md §4.3 W6). The
 * bridge only says which computers it has and whether each may be controlled; how the picture is asked
 * for is kept in this browser. It gives the page the same `BridgeVideoState` as `world/bridgeVideo.ts`.
 * One connection for each source that is watched.
 */
import { headsetOutput } from '../audio/lobbyOutput.ts';
import type { AgentInput } from '../screen/desktopAgent.ts';
import type { KeyboardInput } from '../screen/forwardedScreens.ts';
import type { BridgeVideoState } from '../world/bridgeVideo.ts';
import type { VideoSource } from '../world/bridgeV2.ts';
import type { MinimalStorage, MinimalTransport, MinimalVideoHost, VideoBridgeFrame, VideoStreamPrefs } from './contracts.ts';
import type { PointerInput, VideoSourceManifest, KeyboardInput as WireKeyboardInput } from './wire.ts';

/** The key of the one record in the `prefs` store. */
export const PREFS_KEY = 'prefs';

export const DEFAULT_STREAM_PREFS: Readonly<VideoStreamPrefs> = { width: 1920, height: 1080, fps: 60, bitrate_kbps: 20000, app: 'Desktop' };

const MAX_SOURCES = 16;
/** As the bridge types or takes back by one message. */
const MAX_TEXT = 2000;
/** The first protocol version whose bridge forwards a screen's sound. */
const SOUND_VERSION = 3;

export interface MinimalVideoOptions {
  transport: Pick<MinimalTransport, 'state' | 'send' | 'version'>;
  storage: Pick<MinimalStorage, 'get'>;
  onChange: (state: BridgeVideoState) => void;
  /** For tests. */
  createPeer?: () => RTCPeerConnection;
  /** The device the lobby can be kept on (audio/lobbyOutput.ts); for tests. */
  headset?: () => Promise<string | null>;
}

export interface MinimalVideoAdapter extends MinimalVideoHost {
  /** Asks for a picture that stands on its own, after one was lost. */
  keyframe(sourceId: string): boolean;
}

const line = (v: string | undefined, max: number): string => (v ?? '').replace(/\p{C}+/gu, ' ').trim().slice(0, max);

const whole = (v: unknown, fallback: number, max: number, min = 1): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.max(min, Math.min(max, Math.floor(v))) : fallback;

/** A stored record may be from anywhere: what is not sensible becomes the default. */
function streamPrefs(stored: Partial<VideoStreamPrefs> | undefined): VideoStreamPrefs {
  const d = DEFAULT_STREAM_PREFS;
  return {
    // Within what the bridge takes: it refuses the rest.
    width: whole(stored?.width, d.width, 7680, 64),
    height: whole(stored?.height, d.height, 4320, 64),
    fps: whole(stored?.fps, d.fps, 240),
    bitrate_kbps: whole(stored?.bitrate_kbps, d.bitrate_kbps, 150_000, 100),
    app: line(stored?.app, 200) || d.app,
  };
}

const unit = (v: number): number => Math.min(1, Math.max(0, v));

function pointerInput(input: AgentInput): PointerInput | null {
  if (!Number.isFinite(input.u) || !Number.isFinite(input.v)) return null;
  const base = { action: input.action, u: unit(input.u), v: unit(input.v) };
  if (input.action === 'move') return base;
  if (input.action === 'scroll') return { ...base, dy: Math.max(-10, Math.min(10, input.dy || 0)) };
  return { ...base, button: input.button ?? 'left' };
}

/** Chromium decodes Opus to one channel unless the answer asks for two. */
function inStereo(sdp: string): string {
  const opus = [...sdp.matchAll(/^a=rtpmap:(\d+) opus\//gim)].map((found) => found[1]);
  return opus.reduce((out, payload) => out.replace(new RegExp(`^(a=fmtp:${payload} (?![^\r\n]*\\bstereo=)[^\r\n]*)`, 'm'), '$1;stereo=1'), sdp);
}

/** The first protocol version whose bridge presses single keys. */
const KEYS_VERSION = 3;

function keyboardInput(input: KeyboardInput): WireKeyboardInput | null {
  if (input.action === 'key') return input;
  if (input.action === 'clear') return { action: 'clear' };
  if (input.action === 'text') return input.text === '' ? null : { action: 'text', text: input.text.slice(0, MAX_TEXT) };
  const count = whole(input.count, 0, MAX_TEXT);
  return count === 0 ? null : { action: 'erase', count };
}

export function createMinimalVideoHost(opts: MinimalVideoOptions): MinimalVideoAdapter {
  const createPeer = opts.createPeer ?? (() => new RTCPeerConnection());
  let state: BridgeVideoState = { sources: [], wanted: [], pictures: [] };
  /** The manifest's `control`, which the bridge holds to; asked here so nothing is sent in vain. */
  const control = new Map<string, boolean>();
  const peers = new Map<string, RTCPeerConnection>();
  /** The sound of each that has one; it may come before the picture or after it. */
  const sounds = new Map<string, MediaStreamTrack>();
  /** Those whose sound is played here too. */
  const here = new Set<string>();
  /** Those whose computer was asked not to play it. */
  const room = new Set<string>();
  /** The latest `start` of each source: an earlier one that still reads the preferences gives up. */
  const starts = new Map<string, symbol>();

  const set = (next: Partial<BridgeVideoState>): void => {
    const { problem: _, ...rest } = state;
    state = { ...rest, ...next };
    opts.onChange(state);
  };

  const close = (sourceId: string): void => {
    sounds.delete(sourceId);
    const old = peers.get(sourceId);
    if (!old) return;
    peers.delete(sourceId);
    old.ontrack = null;
    old.onconnectionstatechange = null;
    old.close();
  };

  /** Ends everything this page holds of one, without telling the bridge. */
  const forget = (sourceId: string): void => {
    close(sourceId);
    starts.delete(sourceId);
  };

  const without = (sourceId: string): Pick<BridgeVideoState, 'wanted' | 'pictures'> => ({
    wanted: state.wanted.filter((id) => id !== sourceId),
    pictures: state.pictures.filter((p) => p.source.id !== sourceId),
  });

  const patched = (sourceId: string, patch: Partial<VideoSource>): readonly VideoSource[] =>
    state.sources.map((s) => (s.id === sourceId ? { ...s, ...patch } : s));

  /** Ends one because it cannot go on. */
  const fail = (sourceId: string, problem: string): void => {
    forget(sourceId);
    opts.transport.send({ type: 'video.stop', source_id: sourceId });
    set({ ...without(sourceId), problem });
  };

  const ask = async (sourceId: string, token: symbol): Promise<void> => {
    let stored: Partial<VideoStreamPrefs> | undefined;
    let sound = false;
    let inRoom = false;
    try {
      const prefs = await opts.storage.get('prefs', PREFS_KEY);
      stored = prefs?.video?.[sourceId];
      sound = prefs?.screen_sound === true;
      if (prefs?.screen_sound_here === true) here.add(sourceId);
      else here.delete(sourceId);
      inRoom = sound && prefs?.screen_sound_room === true && !here.has(sourceId);
    } catch (err) {
      console.warn('[vr-lobby] the video preferences cannot be read:', err);
    }
    const asked = sound && (opts.transport.version ?? 0) >= SOUND_VERSION;
    // Asked first: once the computer stops playing its sound, the default device is another one.
    const headset = asked && inRoom ? await (opts.headset ?? headsetOutput)().catch(() => null) : null;
    if (starts.get(sourceId) !== token) return;
    const prefs = streamPrefs(stored);
    // Muted only where the lobby can be kept on the headset: else the player would hear nothing.
    const audio = asked ? { audio: true, ...(headset === null ? {} : { mute_host_audio: true }) } : {};
    if (headset === null) room.delete(sourceId);
    else room.add(sourceId);
    if (!opts.transport.send({ type: 'video.start', source_id: sourceId, ...prefs, ...audio })) {
      forget(sourceId);
      set({ ...without(sourceId), problem: 'The bridge is not connected.' });
      return;
    }
    const problem = asked && inRoom && headset === null ? { problem: 'Its sound stays on this PC: no headset to keep the lobby on.' } : {};
    set({ sources: patched(sourceId, { width: prefs.width, height: prefs.height, fps: prefs.fps, state: 'starting' }), ...problem });
  };

  const heard = (sourceId: string, audio: MediaStreamTrack) => ({
    audio,
    ...(here.has(sourceId) ? { audioHere: true } : {}),
    ...(room.has(sourceId) ? { audioRoom: true } : {}),
  });

  const answer = async (sourceId: string, sdp: string): Promise<void> => {
    close(sourceId);
    let pc: RTCPeerConnection | undefined;
    const current = (): boolean => pc !== undefined && peers.get(sourceId) === pc;
    try {
      pc = createPeer();
      peers.set(sourceId, pc);
      const made = pc;
      pc.ontrack = (ev) => {
        if (!current()) return;
        // A screen is to be seen as it is now; a jitter buffer only adds delay.
        Object.assign(ev.receiver, { playoutDelayHint: 0 });
        if (ev.track.kind === 'audio') {
          sounds.set(sourceId, ev.track);
          const pictures = state.pictures.map((p) => (p.source.id === sourceId ? { ...p, ...heard(sourceId, ev.track) } : p));
          if (state.pictures.some((p) => p.source.id === sourceId)) set({ pictures });
          return;
        }
        try {
          ev.track.contentHint = 'detail';
        } catch {
          // read-only on some engines
        }
        const source = state.sources.find((s) => s.id === sourceId);
        if (!source) return;
        const audio = sounds.get(sourceId);
        const picture = { stream: new MediaStream([ev.track]), track: ev.track, source, ...(audio ? heard(sourceId, audio) : {}) };
        set({ pictures: [...without(sourceId).pictures, picture] });
      };
      pc.onconnectionstatechange = () => {
        if (current() && made.connectionState === 'failed') fail(sourceId, 'The video link to the bridge failed.');
      };
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const answered = await pc.createAnswer();
      await pc.setLocalDescription({ type: 'answer', sdp: inStereo(answered.sdp ?? '') });
      if (!current()) return;
      opts.transport.send({ type: 'video.answer', source_id: sourceId, sdp: pc.localDescription?.sdp ?? '' });
    } catch (err) {
      console.warn('[vr-lobby] the video offer could not be answered:', err);
      if (pc === undefined || current()) fail(sourceId, 'This browser could not show the video.');
    }
  };

  const onState = (frame: Extract<VideoBridgeFrame, { type: 'video.state' }>): void => {
    const id = frame.source_id;
    const allowed = control.get(id) === true;
    const size = (v: number | undefined, old: number): number => whole(v, old, 16384);
    const sources = state.sources.map((s) =>
      s.id === id
        ? {
            ...s,
            state: frame.state,
            width: size(frame.width, s.width),
            height: size(frame.height, s.height),
            fps: size(frame.fps, s.fps),
            pointer: allowed && frame.pointer,
            keyboard: allowed && frame.keyboard,
          }
        : s,
    );
    const watched = state.wanted.includes(id);
    if (watched && frame.state === 'error') {
      forget(id);
      set({ sources, ...without(id), problem: line(frame.detail, 300) || 'The video source failed.' });
    } else if (watched && frame.state === 'idle' && peers.has(id)) {
      // Stopped from the other end.
      forget(id);
      set({ sources, ...without(id) });
    } else set({ sources });
  };

  const controlled = (sourceId: string, what: 'pointer' | 'keyboard'): boolean =>
    control.get(sourceId) === true && state.wanted.includes(sourceId) && state.sources.some((s) => s.id === sourceId && s[what]);

  return {
    get state() {
      return state;
    },

    sources(manifest) {
      const list: VideoSourceManifest[] = [];
      for (const item of manifest.video) {
        if (list.length >= MAX_SOURCES) break;
        if (item.id && item.id.length <= 64 && !list.some((s) => s.id === item.id)) list.push(item);
      }
      control.clear();
      for (const item of list) control.set(item.id, item.control);
      // One that plays may have been taken out of the bridge's configuration.
      for (const id of state.wanted) if (!control.has(id)) forget(id);
      set({
        sources: list.map(({ id, control: may }) => {
          const old = state.sources.find((s) => s.id === id);
          const { width, height, fps } = old ?? DEFAULT_STREAM_PREFS;
          return { id, label: line(id, 80) || id, width, height, fps, state: old?.state ?? 'idle', pointer: may, keyboard: may };
        }),
        wanted: state.wanted.filter((id) => control.has(id)),
        pictures: state.pictures.filter((p) => control.has(p.source.id)),
        keys: (opts.transport.version ?? 0) >= KEYS_VERSION,
      });
    },

    frame(frame) {
      if (frame.type === 'video.offer') {
        if (state.wanted.includes(frame.source_id)) void answer(frame.source_id, frame.sdp);
        else opts.transport.send({ type: 'video.stop', source_id: frame.source_id });
        return;
      }
      onState(frame);
    },

    start(sourceId) {
      if (!control.has(sourceId)) return false;
      if (state.wanted.includes(sourceId)) return true;
      if (opts.transport.state !== 'connected') return false;
      const token = Symbol(sourceId);
      starts.set(sourceId, token);
      set({ wanted: [...state.wanted, sourceId] });
      void ask(sourceId, token);
      return true;
    },

    stop(sourceId) {
      for (const id of sourceId === undefined ? state.wanted : [sourceId]) {
        if (!state.wanted.includes(id)) continue;
        forget(id);
        opts.transport.send({ type: 'video.stop', source_id: id });
        set(without(id));
      }
    },

    reset() {
      for (const id of [...peers.keys()]) close(id);
      sounds.clear();
      here.clear();
      room.clear();
      starts.clear();
      control.clear();
      if (state.sources.length === 0 && state.wanted.length === 0 && state.problem === undefined) return;
      // Not merged: what was known of this bridge (its problem, its keys) goes with it.
      state = { sources: [], wanted: [], pictures: [] };
      opts.onChange(state);
    },

    keyframe(sourceId) {
      return state.wanted.includes(sourceId) && opts.transport.send({ type: 'video.keyframe', source_id: sourceId });
    },

    pointer(sourceId, input) {
      const wire = controlled(sourceId, 'pointer') ? pointerInput(input) : null;
      return wire !== null && opts.transport.send({ type: 'video.pointer', source_id: sourceId, input: wire });
    },

    keyboard(sourceId, input) {
      const known = input.action !== 'key' || (opts.transport.version ?? 0) >= KEYS_VERSION;
      const wire = known && controlled(sourceId, 'keyboard') ? keyboardInput(input) : null;
      return wire !== null && opts.transport.send({ type: 'video.keyboard', source_id: sourceId, input: wire });
    },
  };
}
