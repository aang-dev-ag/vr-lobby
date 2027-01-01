import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isControlMessage, type ControlMessage } from '../protocol/controlMessages.ts';
import { ScreenChannel, type FriendScreen, type SharedScreen } from './screenChannel.ts';

function fakeConnection() {
  const transceivers: { mid: string; direction: string; sender: { track: unknown; replaceTrack: (t: unknown) => Promise<void>; getParameters: () => object; setParameters: () => Promise<void> } }[] = [];
  const addTransceiver = (track: unknown, init: { direction: string }) => {
    const sender = {
      track,
      replaceTrack: async (t: unknown) => void (sender.track = t),
      getParameters: () => ({}),
      setParameters: async () => {},
    };
    const tr = { mid: String(transceivers.length), direction: init.direction, sender };
    transceivers.push(tr);
    return tr;
  };
  return { transceivers, pc: { addTransceiver, getTransceivers: () => transceivers } as unknown as RTCPeerConnection };
}

const screen = (id: string): SharedScreen => ({
  id,
  track: { getSettings: () => ({ width: 1920, height: 1080 }) } as unknown as MediaStreamTrack,
  forwarded: false,
  label: id,
  width: 1920,
  height: 1080,
  placement: { pos: [0, 1.5, 0], yaw: 0, pitch: 0, size: 2 },
});

function setup() {
  const connection = fakeConnection();
  const sent: ControlMessage[] = [];
  const friend: FriendScreen[][] = [];
  const renegotiate = vi.fn(async () => {});
  const channel = new ScreenChannel({
    peerId: 0,
    pc: () => connection.pc,
    send: (m) => void sent.push(m),
    renegotiate,
    prepare: () => {},
    voice: () => undefined,
    onFriendScreens: (s) => void friend.push(s),
  });
  return { ...connection, channel, sent, friend, renegotiate };
}

beforeEach(() => vi.stubGlobal('MediaStream', class {}));

describe('the screens over a connection', () => {
  it('gives a friend on version 1 the first screen only, the old way', async () => {
    const { channel, sent, transceivers } = setup();
    await channel.set([screen('a'), screen('b')]);
    expect(transceivers).toHaveLength(1);
    expect(sent.at(-1)).toEqual({ type: 'screen_state', peer_id: 0, sharing: true, width: 1920, height: 1080, label: 'a' });
    await channel.set([]);
    expect(sent.at(-1)).toMatchObject({ type: 'screen_state', sharing: false });
    expect(transceivers[0].direction).toBe('inactive');
  });

  it('gives a friend on version 2 all of them, and uses a freed media section again', async () => {
    const { channel, sent, transceivers, renegotiate } = setup();
    channel.setFriendVersion(2);
    await channel.set([screen('a'), screen('b')]);
    const msg = sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>;
    expect(isControlMessage(msg)).toBe(true);
    expect(msg.screens.map((s) => [s.id, s.mid])).toEqual([['a', '0'], ['b', '1']]);
    await channel.set([screen('b')]);
    await channel.set([screen('b'), screen('c')]);
    expect(transceivers).toHaveLength(2);
    expect((sent.at(-1) as typeof msg).screens.map((s) => [s.id, s.mid])).toEqual([['b', '1'], ['c', '0']]);
    // Moving a screen is only a message.
    renegotiate.mockClear();
    await channel.set([screen('b'), screen('c')]);
    expect(renegotiate).not.toHaveBeenCalled();
  });

  it('sends a screen’s sound only to a friend who says they can take it', async () => {
    const { channel, sent, transceivers } = setup();
    channel.setFriendVersion(2);
    const sound = {} as MediaStreamTrack;
    await channel.set([{ ...screen('a'), sound }]);
    // A build from before would take a second audio section for the voice.
    expect(transceivers).toHaveLength(1);
    expect((sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>).screens[0]).not.toHaveProperty('sound_mid');

    expect(channel.setFriendHears(true)).toBe(true);
    await channel.set([{ ...screen('a'), sound }]);
    expect(transceivers[1]).toMatchObject({ direction: 'sendonly', sender: { track: sound } });
    const msg = sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>;
    expect(isControlMessage(msg)).toBe(true);
    expect(msg.screens[0]).toMatchObject({ mid: '0', sound_mid: '1' });
    expect(channel.carriesSound(transceivers[1].sender as unknown as RTCRtpSender)).toBe(true);

    await channel.set([screen('a')]);
    expect(transceivers[1]).toMatchObject({ direction: 'sendonly', sender: { track: null } });
    expect((sent.at(-1) as typeof msg).screens[0]).not.toHaveProperty('sound_mid');
    await channel.set([{ ...screen('a'), sound }]);
    expect(transceivers).toHaveLength(2);
  });

  it('turns a screen’s sound off and on, and moves it to another screen, without negotiating anything', async () => {
    const { channel, sent, transceivers, renegotiate } = setup();
    channel.setFriendVersion(2);
    channel.setFriendHears(true);
    const sound = {} as MediaStreamTrack;
    const [a, b] = [screen('a'), screen('b')];
    await channel.set([{ ...a, sound }, b]);
    const sections = transceivers.length;
    const calls = renegotiate.mock.calls.length;
    const list = () => (sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>).screens;
    const soundSection = transceivers.find((t) => t.sender.track === sound)!;

    // Off, as when the friend's PC takes over: the section stays, its track is taken out.
    await channel.set([a, b]);
    expect(soundSection).toMatchObject({ direction: 'sendonly', sender: { track: null } });
    expect(list().every((s) => s.sound_mid === undefined)).toBe(true);
    // On again, now with the other screen: the same section carries it.
    await channel.set([a, { ...b, sound }]);
    expect(soundSection).toMatchObject({ direction: 'sendonly', sender: { track: sound } });
    expect(list().map((s) => s.sound_mid)).toEqual([undefined, soundSection.mid]);
    expect(transceivers).toHaveLength(sections);
    expect(renegotiate.mock.calls.length).toBe(calls);
    // The pictures were never touched.
    expect(transceivers.filter((t) => t !== soundSection).map((t) => [t.direction, t.sender.track])).toEqual([
      ['sendonly', a.track],
      ['sendonly', b.track],
    ]);
  });

  it('opens again a sound section that an earlier build had closed', async () => {
    const { channel, transceivers, renegotiate, pc } = setup();
    channel.setFriendVersion(2);
    const spare = pc.addTransceiver({} as MediaStreamTrack, { direction: 'inactive' });
    channel.adopt({ senders: [], spare: [], friendVersion: 2, friendList: null, friendState: null, limits: { maxPixels: 1e7, maxFps: 60 }, spareSound: [spare.sender], friendHears: true });
    const sound = {} as MediaStreamTrack;
    await channel.set([{ ...screen('a'), sound }]);
    expect(transceivers[0]).toMatchObject({ direction: 'sendonly', sender: { track: sound } });
    expect(transceivers).toHaveLength(2);
    expect(renegotiate).toHaveBeenCalledTimes(1);
  });

  it('says whose PC sound it is with every list, asks a friend it has not heard, and answers one who asks', async () => {
    const { channel, sent } = setup();
    channel.setFriendVersion(2);
    const last = () => sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>;
    await channel.set([screen('a')]);
    // Before the page says: nothing is wanted. The friend's word is not known, so it is asked for.
    expect(last().pc_sound).toEqual({ want: false, at: 0, ask: true });
    expect(isControlMessage(last())).toBe(true);
    await channel.set([screen('a')], { want: true, at: 3 });
    expect(last().pc_sound).toEqual({ want: true, at: 3, ask: true });
    expect(channel.friendPcSound).toBeNull();

    // The friend asks, as a page does after a live update: it is told again, and is no longer asked.
    const before = sent.length;
    channel.handle({ type: 'screens', peer_id: 1, screens: [], pc_sound: { want: true, at: 4, ask: true } });
    expect(channel.friendPcSound).toEqual({ want: true, at: 4 });
    expect(sent).toHaveLength(before + 1);
    expect(last().pc_sound).toEqual({ want: true, at: 3 });
    // One that does not ask is not answered: the two never go on answering each other.
    channel.handle({ type: 'screens', peer_id: 1, screens: [], pc_sound: { want: false, at: 4 } });
    expect(sent).toHaveLength(before + 1);
    expect(channel.friendPcSound).toEqual({ want: false, at: 4 });

    // An older page says nothing of it: it is known as one that does not.
    channel.handle({ type: 'screens', peer_id: 1, screens: [] });
    expect(channel.friendPcSound).toBeNull();
    // What the friend said outlives a live update, and goes with the connection.
    channel.handle({ type: 'screens', peer_id: 1, screens: [], pc_sound: { want: true, at: 9 } });
    const next = setup().channel;
    next.adopt(channel.detach());
    expect(next.friendPcSound).toEqual({ want: true, at: 9 });
    // Which build the friend's page is and whether it hears ours come with it, and go on as they were said.
    next.handle({ type: 'screens', peer_id: 1, screens: [], pc_sound: { want: false, at: 9, build: 'abc1234', heard: true } });
    expect(next.friendPcSound).toEqual({ want: false, at: 9, build: 'abc1234', heard: true });
    await next.set([screen('a')], { want: true, at: 3, build: 'def5678', heard: false });
    expect((sent.at(-1) as Extract<ControlMessage, { type: 'screens' }> | undefined)?.type).toBe('screens');
    channel.close();
    expect(channel.friendPcSound).toBeNull();
  });

  it('takes no claim that is not one', () => {
    const ok = { type: 'screens', peer_id: 1, screens: [] };
    expect(isControlMessage({ ...ok, pc_sound: { want: true, at: 2 } })).toBe(true);
    // With which build it is, and whether it hears ours: a build that knows neither reads the claim as before.
    expect(isControlMessage({ ...ok, pc_sound: { want: true, at: 2, build: 'abc1234', heard: false, more: 1 } })).toBe(true);
    const long = { want: true, at: 1, build: 'x'.repeat(65) };
    for (const bad of [{ want: 'yes', at: 1 }, { want: true, at: -1 }, { want: true, at: 1.5 }, { want: true, at: 1e13 }, { want: true }, null, { want: true, at: 1, ask: 1 }, { want: true, at: 1, build: 7 }, long, { want: true, at: 1, heard: 'no' }]) {
      expect(isControlMessage({ ...ok, pc_sound: bad })).toBe(false);
    }
  });

  it('turns a shared screen’s sound off and on, and takes a new picture for it, without touching the picture’s section', async () => {
    const { channel, sent, transceivers, renegotiate } = setup();
    channel.setFriendVersion(2);
    channel.setFriendHears(true);
    const sound = {} as MediaStreamTrack;
    const shared = screen('a');
    await channel.set([{ ...shared, sound }]);
    const picture = transceivers[0];
    expect(renegotiate).toHaveBeenCalledTimes(1);
    const listed = () => (sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>).screens[0];

    // Off: the sound's track is taken out of its section, nothing is negotiated, and the picture goes on as it was.
    await channel.set([shared]);
    expect(renegotiate).toHaveBeenCalledTimes(1);
    expect(picture).toMatchObject({ direction: 'sendonly', sender: { track: shared.track } });
    expect(listed()).toMatchObject({ id: 'a', mid: '0' });
    expect(listed()).not.toHaveProperty('sound_mid');

    // On again: the section that is there is used, none is added.
    await channel.set([{ ...shared, sound }]);
    expect(renegotiate).toHaveBeenCalledTimes(1);
    expect(transceivers).toHaveLength(2);
    expect(picture).toMatchObject({ direction: 'sendonly', sender: { track: shared.track } });
    expect(listed()).toMatchObject({ mid: '0', sound_mid: '1' });

    // The same setting again, and a stream that was started anew for the same screen: nothing is negotiated.
    await channel.set([{ ...shared, sound }]);
    const next = { ...shared, track: { getSettings: () => ({ width: 1280, height: 720 }) } as unknown as MediaStreamTrack };
    await channel.set([{ ...next, sound }]);
    expect(renegotiate).toHaveBeenCalledTimes(1);
    expect(transceivers).toHaveLength(2);
    expect(picture).toMatchObject({ direction: 'sendonly', sender: { track: next.track } });
    expect(listed()).toMatchObject({ id: 'a', mid: '0', sound_mid: '1' });
  });

  it('gives the friend’s sound with the screen it belongs to', () => {
    const { channel, friend } = setup();
    const entry = { id: 'x', mid: '3', sound_mid: '4', label: 'X', width: 1, height: 1, pos: [0, 1, 0] as [number, number, number], yaw: 0, pitch: 0, size: 2 };
    channel.handle({ type: 'screens', peer_id: 1, screens: [entry] });
    const sound = {} as MediaStreamTrack;
    channel.friendSound('4', sound);
    expect(friend.at(-1)?.[0].sound).toBe(sound);
    const { sound_mid: _, ...silent } = entry;
    channel.handle({ type: 'screens', peer_id: 1, screens: [silent] });
    expect(friend.at(-1)?.[0].sound).toBeUndefined();
  });

  it('says whether a screen’s sound holds anything of the friend’s', async () => {
    const { channel, sent, friend } = setup();
    channel.setFriendVersion(2);
    channel.setFriendHears(true);
    await channel.set([{ ...screen('a'), sound: {} as MediaStreamTrack, soundClean: false }]);
    const msg = sent.at(-1) as Extract<ControlMessage, { type: 'screens' }>;
    expect(isControlMessage(msg)).toBe(true);
    expect(msg.screens[0]).toMatchObject({ sound_clean: false });
    channel.handle({ type: 'screens', peer_id: 1, screens: [{ ...msg.screens[0], sound_clean: true }] });
    expect(friend.at(-1)?.[0].soundClean).toBe(true);
    const { sound_clean: _, ...older } = msg.screens[0];
    channel.handle({ type: 'screens', peer_id: 1, screens: [older] });
    expect(friend.at(-1)?.[0].soundClean).toBeUndefined();
  });

  it('does not shrink a shared screen for the pictures of the room’s windows beside it', async () => {
    const { channel, transceivers } = setup();
    const scales: number[] = [];
    channel.setFriendVersion(2);
    await channel.set([screen('a')]);
    for (const tr of transceivers) tr.sender.setParameters = async () => {};
    const sized = (id: string) => ({ ...screen(id), mirrored: true });
    const other = setup();
    other.channel.setFriendVersion(2);
    const add = other.pc.addTransceiver.bind(other.pc);
    other.pc.addTransceiver = ((track: MediaStreamTrack, init: RTCRtpTransceiverInit) => {
      const tr = add(track, init);
      tr.sender.setParameters = async (params?: RTCRtpSendParameters) => void scales.push(params!.encodings[0]!.scaleResolutionDownBy!);
      return tr;
    }) as typeof other.pc.addTransceiver;
    await other.channel.set([screen('a'), sized('w1'), sized('w2'), sized('w3')]);
    expect(scales).toEqual([1, 1, 1, 1]);
  });

  it('puts the friend’s list together with their tracks, in whichever order they come', () => {
    const { channel, friend } = setup();
    const entry = { id: 'x', mid: '3', label: 'X', width: 1, height: 1, pos: [0, 1, 0] as [number, number, number], yaw: 0, pitch: 0, size: 2 };
    expect(channel.handle({ type: 'screens', peer_id: 1, screens: [entry] })).toBe(true);
    expect(friend.at(-1)).toMatchObject([{ id: 'x', stream: null }]);
    const stream = {} as MediaStream;
    channel.friendTrack('3', { readyState: 'live' } as MediaStreamTrack, stream);
    expect(friend.at(-1)?.[0].stream).toBe(stream);
    // A friend on version 1 says it with screen_state.
    channel.handle({ type: 'screen_state', peer_id: 1, sharing: true, width: 2, height: 2 });
    expect(friend.at(-1)).toMatchObject([{ placement: null, stream }]);
    channel.handle({ type: 'screen_state', peer_id: 1, sharing: false, width: 0, height: 0 });
    expect(friend.at(-1)).toEqual([]);
    expect(channel.handle({ type: 'layout_change', layout: 'co-watch' })).toBe(false);
  });

  it('applies bitrate profile changes and keeps multi-screen high-res floor at 1080p', async () => {
    const { channel, pc } = setup();
    const params: RTCRtpSendParameters[] = [];
    const add = pc.addTransceiver.bind(pc);
    pc.addTransceiver = ((track: MediaStreamTrack, init: RTCRtpTransceiverInit) => {
      const tr = add(track, init);
      tr.sender.setParameters = async (next?: RTCRtpSendParameters) => {
        if (next) params.push(structuredClone(next));
      };
      return tr;
    }) as typeof pc.addTransceiver;
    channel.setFriendVersion(2);
    const large = (id: string): SharedScreen => ({
      ...screen(id),
      track: { getSettings: () => ({ width: 2560, height: 1440 }) } as unknown as MediaStreamTrack,
      width: 2560,
      height: 1440,
    });
    await channel.set([large('a'), large('b'), large('c'), large('d'), large('e')]);
    // Five 1440p screens under 4K maxPixels still stay at >= 1080p each.
    const lastScale = params.at(-1)?.encodings[0]?.scaleResolutionDownBy ?? 0;
    expect(lastScale).toBeCloseTo(Math.sqrt((2560 * 1440) / (1920 * 1080)));
    const maxRate = params.at(-1)?.encodings[0]?.maxBitrate ?? 0;

    params.length = 0;
    channel.setBitrateProfile('standard');
    await vi.waitFor(() => expect(params.length).toBeGreaterThan(0));
    const standardRate = params.at(-1)?.encodings[0]?.maxBitrate ?? 0;
    expect(standardRate).toBeLessThan(maxRate);
  });
});
