import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeVideoState } from '../world/bridgeVideo.ts';
import type { MinimalStorage, VideoStreamPrefs } from './contracts.ts';
import { createMinimalVideoHost, DEFAULT_STREAM_PREFS, SOUND_BACK, SOUND_STAYS, type ScreenPrefs } from './videoAdapter.ts';
import type { Manifest, PageFrame } from './wire.ts';

const manifest = (video = [{ id: 'laptop', control: true }, { id: 'tv', control: false }]): Manifest => ({
  executables: [],
  endpoints: [],
  video,
  features: { web_fetch: false, open_url: false, file_read: false },
});

class FakePeer {
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  answerSdp = 'answer-sdp';
  remote: unknown = null;
  closed = false;
  ontrack: ((ev: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  async setRemoteDescription(d: unknown): Promise<void> {
    this.remote = d;
  }
  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: this.answerSdp };
  }
  async setLocalDescription(d: { type: string; sdp: string }): Promise<void> {
    this.localDescription = d;
  }
  close(): void {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'MediaStream',
    class {
      constructor(readonly tracks: unknown[]) {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(video: Record<string, VideoStreamPrefs> = {}, extra: { version?: number; screen_sound?: boolean; screen_sound_here?: boolean; screen_sound_room?: boolean; headset?: string | null; trial?: boolean; answerSdp?: string } = {}) {
  const sent: PageFrame[] = [];
  const peers: FakePeer[] = [];
  const states: BridgeVideoState[] = [];
  /** Each time the lobby was put on the headset: how to say that it no longer is, and whether the watch has ended. */
  const holds: Array<{ lost: (why: string) => void; released: boolean }> = [];
  const transport = {
    ...(extra.version === undefined ? {} : { version: extra.version }),
    state: 'connected' as 'connected' | 'off',
    send: (frame: PageFrame) => {
      sent.push(frame);
      return true;
    },
  };
  const prefs = { version: 1, video, auto_approve: false, lend: false, remotes: [], screen_sound: extra.screen_sound, screen_sound_here: extra.screen_sound_here, screen_sound_room: extra.screen_sound_room };
  const storage = { get: async () => prefs } as unknown as MinimalStorage;
  const host = createMinimalVideoHost({
    transport,
    storage,
    onChange: (s) => states.push(s),
    roomSound: () => extra.trial ?? true,
    hold: async (lost) => {
      if ((extra.headset ?? null) === null) return null;
      const hold = { lost, released: false };
      holds.push(hold);
      return { release: () => void (hold.released = true) };
    },
    createPeer: () => {
      const peer = new FakePeer();
      if (extra.answerSdp) peer.answerSdp = extra.answerSdp;
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
  });
  host.sources(manifest());
  const watch = async (id: string): Promise<FakePeer> => {
    expect(host.start(id)).toBe(true);
    await settle();
    host.frame({ type: 'video.offer', source_id: id, sdp: 'offer-sdp' });
    await settle();
    return peers.at(-1)!;
  };
  /** The picture and the sound of a screen that is watched arrive. */
  const play = async (id: string) => {
    const peer = await watch(id);
    const tracks = { audio: { kind: 'audio' }, video: { kind: 'video', contentHint: '' } };
    peer.ontrack!({ receiver: {}, track: tracks.video });
    peer.ontrack!({ receiver: {}, track: tracks.audio });
    return { peer, tracks };
  };
  return { host, sent, peers, states, transport, watch, play, holds, prefs: prefs as unknown as ScreenPrefs };
}

describe('the sources', () => {
  it('come from the manifest, with control as pointer and keyboard', () => {
    const t = setup();
    expect(t.host.state.sources).toEqual([
      { id: 'laptop', label: 'laptop', width: 1920, height: 1080, fps: 60, state: 'idle', pointer: true, keyboard: true },
      { id: 'tv', label: 'tv', width: 1920, height: 1080, fps: 60, state: 'idle', pointer: false, keyboard: false },
    ]);
  });

  it('are asked for with the defaults, or with what is stored for that source', async () => {
    const stored = { width: 1280, height: 720, fps: 90, bitrate_kbps: 8000, app: 'Steam' };
    const t = setup({ tv: stored });
    t.host.start('laptop');
    t.host.start('tv');
    await settle();
    expect(t.sent).toEqual([
      { type: 'video.start', source_id: 'laptop', ...DEFAULT_STREAM_PREFS },
      { type: 'video.start', source_id: 'tv', ...stored },
    ]);
    expect(t.host.state.sources[1]).toMatchObject({ width: 1280, height: 720, fps: 90, state: 'starting' });
  });

  it('are not asked for without a bridge, by an unknown id, or after a stop that came first', async () => {
    const t = setup();
    expect(t.host.start('nowhere')).toBe(false);
    t.transport.state = 'off';
    expect(t.host.start('laptop')).toBe(false);
    t.transport.state = 'connected';
    t.host.start('laptop');
    t.host.stop('laptop');
    await settle();
    expect(t.sent).toEqual([{ type: 'video.stop', source_id: 'laptop' }]);
  });
});

describe('the sound', () => {
  const answerSdp = 'm=audio 9 RTP\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n';

  it('is asked of a bridge that forwards it, on or off, so that turning it on needs no new stream', async () => {
    for (const [extra, asked] of [
      [{ version: 3, screen_sound: true }, true],
      [{ version: 2, screen_sound: true }, undefined],
      [{ version: 3 }, true],
      [{ version: 3, screen_sound: false }, true],
    ] as const) {
      const t = setup({}, extra);
      t.host.start('laptop');
      await settle();
      expect(t.sent[0]).toMatchObject({ type: 'video.start' });
      expect((t.sent[0] as { audio?: boolean }).audio).toBe(asked);
    }
  });

  it('is marked for playing here only when the screens are another computer’s', async () => {
    for (const elsewhere of [false, true]) {
      const t = setup({}, { version: 3, screen_sound: true, screen_sound_here: elsewhere });
      const peer = await t.watch('laptop');
      peer.ontrack!({ receiver: {}, track: { kind: 'video', contentHint: '' } });
      peer.ontrack!({ receiver: {}, track: { kind: 'audio' } });
      expect(t.host.state.pictures[0]!.audioHere).toBe(elsewhere ? true : undefined);
    }
  });

  it('is taken off the computer only where the lobby can be kept on the headset', async () => {
    for (const headset of ['index', null]) {
      const t = setup({}, { version: 3, screen_sound: true, screen_sound_room: true, headset });
      const peer = await t.watch('laptop');
      expect((t.sent[0] as { mute_host_audio?: boolean }).mute_host_audio).toBe(headset ? true : undefined);
      peer.ontrack!({ receiver: {}, track: { kind: 'video', contentHint: '' } });
      peer.ontrack!({ receiver: {}, track: { kind: 'audio' } });
      expect(t.host.state.pictures[0]!.audioRoom).toBe(headset ? true : undefined);
      expect(t.states.some((s) => s.problem === SOUND_STAYS)).toBe(headset === null);
      expect(t.host.soundProblem).toBe(headset === null ? SOUND_STAYS : '');
    }
  });

  it('is not taken off the computer where "from the screen" is not on trial: one stored is plain "On"', async () => {
    const t = setup({}, { version: 3, screen_sound: true, screen_sound_room: true, headset: 'index', trial: false });
    const peer = await t.watch('laptop');
    expect(t.sent[0]).toMatchObject({ type: 'video.start', audio: true });
    expect(t.sent[0]).not.toHaveProperty('mute_host_audio');
    expect(t.holds).toEqual([]);
    peer.ontrack!({ receiver: {}, track: { kind: 'video', contentHint: '' } });
    peer.ontrack!({ receiver: {}, track: { kind: 'audio' } });
    expect(t.host.state.pictures[0]!.audioRoom).toBeUndefined();
    expect(t.host.soundProblem).toBe('');
  });

  it('goes back to the computer at once when the lobby is no longer on the headset, and stays there', async () => {
    const t = setup({}, { version: 3, screen_sound: true, screen_sound_room: true, headset: 'index' });
    await t.watch('laptop');
    expect(t.sent[0]).toMatchObject({ type: 'video.start', mute_host_audio: true });
    t.sent.length = 0;
    t.holds[0]!.lost('the headset is gone');
    await settle();
    expect(t.holds[0]!.released).toBe(true);
    // Stopped, so that the host puts its own device back, and shown again playing its own sound.
    expect(t.sent.map((f) => f.type)).toEqual(['video.stop', 'video.start']);
    expect(t.sent[1]).toMatchObject({ source_id: 'laptop', audio: true });
    expect(t.sent[1]).not.toHaveProperty('mute_host_audio');
    expect(t.host.state.wanted).toEqual(['laptop']);
    expect(t.host.soundProblem).toBe(SOUND_BACK);
    expect(t.states.some((s) => s.problem === SOUND_BACK)).toBe(true);
    // Its sound is this PC's own again.
    t.host.frame({ type: 'video.offer', source_id: 'laptop', sdp: 'offer-sdp' });
    await settle();
    const peer = t.peers.at(-1)!;
    peer.ontrack!({ receiver: {}, track: { kind: 'video', contentHint: '' } });
    peer.ontrack!({ receiver: {}, track: { kind: 'audio' } });
    expect(t.host.state.pictures[0]!.audioRoom).toBeUndefined();
    // Nor is it tried again by this page: nobody is asked to be silent.
    t.host.stop('laptop');
    t.sent.length = 0;
    await t.watch('laptop');
    expect(t.sent[0]).not.toHaveProperty('mute_host_audio');
    expect(t.holds).toHaveLength(1);
  });

  it('ends the watch on the headset with the screen, and a late loss changes nothing', async () => {
    const t = setup({}, { version: 3, screen_sound: true, screen_sound_room: true, headset: 'index' });
    await t.watch('laptop');
    t.host.stop('laptop');
    expect(t.holds[0]!.released).toBe(true);
    t.sent.length = 0;
    t.holds[0]!.lost('late');
    await settle();
    expect(t.sent).toEqual([]);
    expect(t.host.soundProblem).toBe('');
  });

  it('goes with the picture whichever comes first, and is answered in stereo', async () => {
    for (const order of [
      ['audio', 'video'],
      ['video', 'audio'],
    ]) {
      const t = setup({}, { version: 3, screen_sound: true, answerSdp });
      const peer = await t.watch('laptop');
      expect(t.sent.at(-1)).toMatchObject({ sdp: answerSdp.replace('useinbandfec=1', 'useinbandfec=1;stereo=1') });
      const tracks = { audio: { kind: 'audio' }, video: { kind: 'video', contentHint: '' } };
      for (const kind of order) peer.ontrack!({ receiver: {}, track: tracks[kind as 'audio' | 'video'] });
      expect(t.host.state.pictures).toHaveLength(1);
      expect(t.host.state.pictures[0]!.track).toBe(tracks.video);
      expect(t.host.state.pictures[0]!.audio).toBe(tracks.audio);
    }
  });

  it('keeps stored sizes within what the bridge takes', async () => {
    const t = setup({ laptop: { width: 16000, height: 1, fps: 60, bitrate_kbps: 900_000, app: 'Desktop' } });
    t.host.start('laptop');
    await settle();
    expect(t.sent[0]).toMatchObject({ width: 7680, height: 64, bitrate_kbps: 150_000 });
  });
});

describe('the connection', () => {
  it('answers an offer and shows the picture', async () => {
    const t = setup();
    const peer = await t.watch('laptop');
    expect(peer.remote).toEqual({ type: 'offer', sdp: 'offer-sdp' });
    expect(t.sent.at(-1)).toEqual({ type: 'video.answer', source_id: 'laptop', sdp: 'answer-sdp' });
    const track = { contentHint: '' };
    peer.ontrack!({ receiver: {}, track });
    expect(t.host.state.pictures).toHaveLength(1);
    expect(track.contentHint).toBe('detail');
    expect(t.host.keyframe('laptop')).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.keyframe', source_id: 'laptop' });
  });

  it('stops an offer nobody asked for', () => {
    const t = setup();
    t.host.frame({ type: 'video.offer', source_id: 'laptop', sdp: 'x' });
    expect(t.sent).toEqual([{ type: 'video.stop', source_id: 'laptop' }]);
    expect(t.peers).toHaveLength(0);
  });

  it('takes the state, and ends on an error or a failed link', async () => {
    const t = setup();
    const first = await t.watch('laptop');
    t.host.frame({ type: 'video.state', source_id: 'laptop', state: 'live', width: 2560, height: 1440, pointer: true, keyboard: false });
    expect(t.host.state.sources[0]).toMatchObject({ state: 'live', width: 2560, height: 1440, pointer: true, keyboard: false });
    t.host.frame({ type: 'video.state', source_id: 'laptop', state: 'error', detail: 'no\nsidecar', pointer: false, keyboard: false });
    expect(first.closed).toBe(true);
    expect(t.host.state).toMatchObject({ wanted: [], problem: 'no sidecar' });

    const second = await t.watch('laptop');
    second.connectionState = 'failed';
    second.onconnectionstatechange!();
    expect(second.closed).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.stop', source_id: 'laptop' });
    expect(t.host.state.problem).toContain('failed');
  });

  it('is torn down by stop, by reset and when its source goes', async () => {
    const t = setup();
    const laptop = await t.watch('laptop');
    const tv = await t.watch('tv');
    t.host.stop();
    expect(laptop.closed && tv.closed).toBe(true);
    expect(t.host.state.wanted).toEqual([]);

    const again = await t.watch('laptop');
    t.host.sources(manifest([{ id: 'tv', control: false }]));
    expect(again.closed).toBe(true);
    expect(t.host.state.wanted).toEqual([]);

    const last = await t.watch('tv');
    const before = t.sent.length;
    t.host.reset();
    expect(last.closed).toBe(true);
    expect(t.host.state).toEqual({ sources: [], wanted: [], pictures: [] });
    expect(t.sent).toHaveLength(before);
    expect(t.host.start('tv')).toBe(false);
  });
});

describe('input', () => {
  it('is nested under `input`', async () => {
    const t = setup();
    await t.watch('laptop');
    expect(t.host.pointer('laptop', { action: 'down', u: 1.5, v: 0.25 })).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.pointer', source_id: 'laptop', input: { action: 'down', u: 1, v: 0.25, button: 'left' } });
    expect(t.host.pointer('laptop', { action: 'scroll', u: 0, v: 0, dy: 99 })).toBe(true);
    expect(t.sent.at(-1)).toMatchObject({ input: { action: 'scroll', dy: 10 } });
    expect(t.host.keyboard('laptop', { action: 'text', text: 'hello' })).toBe(true);
    expect(t.sent.at(-1)).toEqual({ type: 'video.keyboard', source_id: 'laptop', input: { action: 'text', text: 'hello' } });
    expect(t.host.keyboard('laptop', { action: 'erase', count: 3 })).toBe(true);
    expect(t.sent.at(-1)).toMatchObject({ input: { action: 'erase', count: 3 } });
  });

  it('is refused without control, without watching and when empty', async () => {
    const t = setup();
    expect(t.host.pointer('laptop', { action: 'move', u: 0, v: 0 })).toBe(false);
    await t.watch('tv');
    // Even if the bridge's state frame claimed otherwise.
    t.host.frame({ type: 'video.state', source_id: 'tv', state: 'live', pointer: true, keyboard: true });
    const before = t.sent.length;
    expect(t.host.pointer('tv', { action: 'move', u: 0, v: 0 })).toBe(false);
    expect(t.host.keyboard('tv', { action: 'clear' })).toBe(false);
    await t.watch('laptop');
    const after = t.sent.length;
    expect(t.host.keyboard('laptop', { action: 'text', text: '' })).toBe(false);
    expect(t.host.pointer('laptop', { action: 'move', u: Number.NaN, v: 0 })).toBe(false);
    expect(t.sent).toHaveLength(after);
    expect(before).toBeLessThan(after);
  });
});

describe('a setting changed while a screen plays', () => {
  it('turns the sound on and off at once, with the same picture and nothing asked of the bridge', async () => {
    const t = setup({}, { version: 3 });
    const { peer, tracks } = await t.play('laptop');
    const picture = t.host.state.pictures[0]!;
    expect(picture.audio).toBeUndefined();
    t.sent.length = 0;

    t.host.prefsChanged({ ...t.prefs, screen_sound: true });
    expect(t.host.state.pictures[0]).toMatchObject({ track: tracks.video, stream: picture.stream, audio: tracks.audio });
    expect(t.host.state.pictures[0]!.audioHere).toBeUndefined();

    // Another computer's: played here as well, still the same stream.
    t.host.prefsChanged({ ...t.prefs, screen_sound: true, screen_sound_here: true });
    expect(t.host.state.pictures[0]).toMatchObject({ track: tracks.video, audio: tracks.audio, audioHere: true });

    t.host.prefsChanged({ ...t.prefs, screen_sound: false });
    expect(t.host.state.pictures[0]!.track).toBe(tracks.video);
    expect(t.host.state.pictures[0]).not.toHaveProperty('audio');
    expect(t.host.state.pictures[0]).not.toHaveProperty('audioHere');

    await settle();
    expect(t.sent).toEqual([]);
    expect(peer.closed).toBe(false);
    expect(t.peers).toHaveLength(1);
    expect(t.host.note).toBe('');
  });

  it('tells nobody when nothing changed for the screens', async () => {
    const t = setup({}, { version: 3, screen_sound: true });
    await t.play('laptop');
    const before = t.states.length;
    t.host.prefsChanged({ ...t.prefs });
    await settle();
    expect(t.states).toHaveLength(before);
  });

  it('asks for the stream anew for another picture quality, by itself, and keeps the screen until the new picture is there', async () => {
    const t = setup({}, { version: 3, screen_sound: true });
    const first = await t.play('laptop');
    await t.play('tv');
    t.sent.length = 0;
    const smaller = { width: 1280, height: 720, fps: 30, bitrate_kbps: 8000, app: 'Desktop' };

    t.host.prefsChanged({ ...t.prefs, video: { laptop: smaller } });
    await settle();
    // Only the one whose stream changed.
    expect(t.sent).toEqual([
      { type: 'video.stop', source_id: 'laptop' },
      { type: 'video.start', source_id: 'laptop', ...smaller, audio: true },
    ]);
    expect(first.peer.closed).toBe(true);
    expect(t.host.state.wanted).toEqual(['laptop', 'tv']);
    // Its screen is still there, with the last picture and without the sound that ended with the stream.
    const kept = t.host.state.pictures.find((p) => p.source.id === 'laptop')!;
    expect(kept.track).toBe(first.tracks.video);
    expect(kept).not.toHaveProperty('audio');
    expect(t.host.note).toContain('laptop');
    expect(t.host.note).not.toContain('tv');

    // The bridge says that the old one ended: the screen is not taken for one that was stopped.
    t.host.frame({ type: 'video.state', source_id: 'laptop', state: 'idle', pointer: false, keyboard: false });
    expect(t.host.state.wanted).toContain('laptop');
    t.host.frame({ type: 'video.offer', source_id: 'laptop', sdp: 'offer-sdp' });
    await settle();
    const video = { kind: 'video', contentHint: '' };
    t.peers.at(-1)!.ontrack!({ receiver: {}, track: video });
    const pictures = t.host.state.pictures.filter((p) => p.source.id === 'laptop');
    expect(pictures).toHaveLength(1);
    expect(pictures[0]!.track).toBe(video);
    expect(t.host.note).toBe('');

    // The same quality again changes nothing.
    t.sent.length = 0;
    t.host.prefsChanged({ ...t.prefs, video: { laptop: smaller } });
    await settle();
    expect(t.sent).toEqual([]);
  });

  it('asks for the stream anew when its computer is to be silent, or no longer', async () => {
    const t = setup({}, { version: 3, screen_sound: true, headset: 'index' });
    await t.play('laptop');
    t.sent.length = 0;

    t.host.prefsChanged({ ...t.prefs, screen_sound: true, screen_sound_room: true });
    await settle();
    expect(t.sent).toEqual([
      { type: 'video.stop', source_id: 'laptop' },
      { type: 'video.start', source_id: 'laptop', ...DEFAULT_STREAM_PREFS, audio: true, mute_host_audio: true },
    ]);
    expect(t.holds).toHaveLength(1);

    t.sent.length = 0;
    t.host.prefsChanged({ ...t.prefs, screen_sound: false, screen_sound_room: false });
    await settle();
    expect(t.sent).toEqual([
      { type: 'video.stop', source_id: 'laptop' },
      { type: 'video.start', source_id: 'laptop', ...DEFAULT_STREAM_PREFS, audio: true },
    ]);
    // The watch on the headset ends with the silence.
    expect(t.holds[0]!.released).toBe(true);
  });

  it('drops the note with a screen that is taken down while it starts anew', async () => {
    const t = setup({}, { version: 3 });
    await t.play('laptop');
    t.host.prefsChanged({ ...t.prefs, video: { laptop: { ...DEFAULT_STREAM_PREFS, fps: 30 } } });
    expect(t.host.note).not.toBe('');
    t.host.stop('laptop');
    expect(t.host.note).toBe('');
    expect(t.host.state.pictures).toEqual([]);
  });
});
