import { describe, expect, it, vi } from 'vitest';
import { createRoomVoices, type RoomVoicesOptions } from './roomVoices.ts';
import type { WorldVoiceMessage } from './types.ts';
import { TALK_RELEASE_MS } from './voiceFloor.ts';
import { SPEAKING_REPEAT_MS, SPEAKING_TIMEOUT_MS } from './voiceShare.ts';

/** As much of an audio context as a voice needs: every sound is two seconds long. */
function fakeAudio() {
  const sources: Array<{ started: boolean; stopped: boolean; at: unknown }> = [];
  const node = () => ({ connect: <T>(to: T): T => to, disconnect: () => {}, gain: { value: 0, setTargetAtTime: () => {} }, positionX: { value: 0 }, positionY: { value: 0 }, positionZ: { value: 0 }, context: { currentTime: 0 } });
  const context = {
    currentTime: 0,
    destination: {},
    decodeAudioData: () => Promise.resolve({ duration: 2 }),
    createBufferSource: () => {
      const source = { ...node(), buffer: null, onended: null, started: false, stopped: false, at: null, start: () => (source.started = true), stop: () => (source.stopped = true) };
      sources.push(source);
      return source;
    },
    createPanner: node,
    createGain: node,
  };
  return { sources, audio: { audioContext: context as unknown as AudioContext, ensureContext: () => Promise.resolve() } };
}

function room(stored: string | null = '1') {
  const { sources, audio } = fakeAudio();
  const sent: WorldVoiceMessage[] = [];
  const state = { stored, time: 0, heads: [] as string[], slaps: [] as unknown[] };
  const options: RoomVoicesOptions = {
    audio,
    headOf: ({ kind, id }) => {
      state.heads.push(`${kind}:${id}`);
      return [1, 1.5, 2];
    },
    gaze: () => ({ pos: { x: 0, y: 1.5, z: 0 }, forward: { x: 0, y: 0, z: -1 } }),
    hrtf: false,
    send: (message) => sent.push(message),
    callerOf: () => ({ by: 'a1' }),
    bodyOf: () => 'p1',
    hasPuppet: (puppet) => puppet === 'p1',
    slapped: (puppet, own) => state.slaps.push([puppet, own]),
    stored: { read: () => state.stored, write: (value) => (state.stored = value) },
    button: { classList: { toggle: () => {} }, textContent: '', onclick: null } as unknown as HTMLButtonElement,
    now: () => state.time,
  };
  const voices = createRoomVoices(options);
  const voiceParts = (): number => sent.filter((m) => m.type === 'world_voice' && m.part === 0).length;
  return { voices, sources, sent, state, voiceParts };
}

const SOUND = Uint8Array.from([82, 73, 70, 70]);

describe('the voices of the room', () => {
  it('keeps the volume an agent chose for itself, and refuses one out of range', async () => {
    const { voices } = room();
    expect(await voices.ops.puppet_volume({})).toEqual({ volume: 1 });
    expect(await voices.ops.puppet_volume({ volume: 0.4 })).toEqual({ volume: 0.4 });
    expect(await voices.ops.puppet_volume({})).toEqual({ volume: 0.4 });
    await expect(voices.ops.puppet_volume({ volume: 3 })).rejects.toThrow('volume');
  });

  it('falls silent at a slap, also what is still being understood, and stops that puppet’s agent', async () => {
    const { voices, sources, state } = room();
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    const coming = voices.speakOp({ audio_b64: 'UklGRg==' });
    voices.slap('p1', true);
    await coming;
    expect(sources.map((s) => s.stopped)).toEqual([true]);
    expect(voices.agentVoice.speaking).toEqual([]);
    expect(state.slaps).toEqual([['p1', true]]);
  });

  it('takes the friend’s slap on one of this side’s as one of its own, and says so back', async () => {
    const { voices, sources, sent, state } = room();
    voices.share.peerJoined();
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    voices.share.handleMessage({ type: 'world_hush', actor: 'p1', yours: true });
    expect(sources[0].stopped).toBe(true);
    expect(state.slaps).toEqual([['p1', true]]);
    expect(sent).toContainEqual({ type: 'world_hush', actor: 'p1' });
  });

  it('has this side’s agent wait while its player holds the talk control, and a moment after', async () => {
    const { voices, sources, state } = room();
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    voices.update({ held: true, heard: false });
    expect(sources[0].stopped).toBe(true);
    expect(voices.agentVoice.speaking).toEqual([]);
    state.time = TALK_RELEASE_MS - 1;
    voices.update({ held: false, heard: false });
    expect(voices.agentVoice.speaking).toEqual([]);
    state.time = TALK_RELEASE_MS;
    voices.update({ held: false, heard: false });
    expect(voices.agentVoice.speaking).toEqual(['a1']);
    voices.dispose();
  });

  it('holds the agent’s voice on both pages while either player talks, and lets it go on on both', async () => {
    const mine = room();
    const theirs = room();
    mine.voices.share.peerJoined();
    theirs.voices.share.peerJoined();
    /** What each page sent reaches the other. */
    const deliver = () => {
      for (const message of mine.sent.splice(0)) theirs.voices.share.handleMessage(message);
      for (const message of theirs.sent.splice(0)) mine.voices.share.handleMessage(message);
    };
    deliver();
    await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
    mine.voices.update();
    deliver();
    await vi.waitFor(() => expect(theirs.voices.agentVoice.speaking).toEqual(['their:p1']));

    // Either of them: the one whose agent it is, then the friend.
    for (const talker of [mine, theirs]) {
      talker.voices.update({ held: true, heard: false });
      deliver();
      expect(mine.voices.agentVoice.speaking).toEqual([]);
      expect(theirs.voices.agentVoice.speaking).toEqual([]);
      talker.state.time += TALK_RELEASE_MS;
      talker.voices.update({ held: false, heard: false });
      deliver();
      expect(mine.voices.agentVoice.speaking).toEqual(['a1']);
      expect(theirs.voices.agentVoice.speaking).toEqual(['their:p1']);
    }
    mine.voices.dispose();
    theirs.voices.dispose();
  });

  it('says again that its player talks, and waits no longer for a friend of whom nothing more comes', async () => {
    const { voices, sent, state } = room();
    voices.share.peerJoined();
    const said = () => sent.flatMap((m) => (m.type === 'world_speaking' ? [m.on] : []));
    voices.update({ held: true, heard: false });
    voices.update({ held: true, heard: false });
    expect(said()).toEqual([true]);
    state.time = SPEAKING_REPEAT_MS;
    voices.update({ held: true, heard: false });
    expect(said()).toEqual([true, true]);
    state.time += TALK_RELEASE_MS;
    voices.update({ held: false, heard: false });
    voices.update({ held: false, heard: false });
    expect(said()).toEqual([true, true, false]);

    await voices.speakOp({ audio_b64: 'UklGRg==' });
    voices.share.handleMessage({ type: 'world_speaking', on: true });
    expect(voices.agentVoice.speaking).toEqual([]);
    state.time += SPEAKING_TIMEOUT_MS;
    voices.update();
    expect(voices.agentVoice.speaking).toEqual(['a1']);
    voices.dispose();
  });

  it('plays a sample from the puppet’s head and cuts off the one before', async () => {
    const { voices, sources, state } = room();
    expect(await voices.sample('p1', SOUND)).toBe(2);
    expect(state.heads).toContain('puppet:p1');
    expect(sources).toHaveLength(1);
    expect(await voices.sample('p1', SOUND)).toBe(2);
    // The first was stopped, not waited for.
    expect(sources.map((s) => [s.started, s.stopped])).toEqual([[true, true], [true, false]]);
    expect(voices.agentVoice.speaking).toEqual(['puppet:p1']);
    voices.dispose();
  });

  it('plays and sends nothing for a player who has voices muted, and does not turn them on', async () => {
    const { voices, sources, sent, state } = room(null);
    expect(voices.on).toBe(false);
    voices.share.peerJoined();
    voices.share.handleMessage({ type: 'world_voice_hears', on: true });
    sent.length = 0;
    expect(await voices.sample('p1', SOUND)).toBeNull();
    voices.update();
    expect(sources).toEqual([]);
    expect(sent).toEqual([]);
    expect(state.stored).toBe('0');
    voices.dispose();
  });

  it('lets a listening friend hear samples one after another, the newest of those that wait', async () => {
    vi.useFakeTimers();
    const { voices, voiceParts, state } = room();
    voices.share.peerJoined();
    voices.share.handleMessage({ type: 'world_voice_hears', on: true });
    await voices.sample('p1', SOUND);
    await voices.sample('p1', SOUND);
    await voices.sample('p1', SOUND);
    for (let i = 0; i < 5; i++) voices.update();
    // Three presses in the time of one sample: the friend has the first only.
    expect(voiceParts()).toBe(1);
    state.time = 2100;
    vi.advanceTimersByTime(2100);
    for (let i = 0; i < 5; i++) voices.update();
    expect(voiceParts()).toBe(2);
    vi.advanceTimersByTime(10_000);
    for (let i = 0; i < 5; i++) voices.update();
    expect(voiceParts()).toBe(2);
    // A puppet that is not in the room is nobody's voice for the friend.
    state.time = 10_000;
    await voices.sample('gone', SOUND);
    voices.update();
    expect(voiceParts()).toBe(2);
    voices.dispose();
    vi.useRealTimers();
  });

  it('still plays what an agent says, from its body, and shares it', async () => {
    const { voices, voiceParts, state } = room();
    voices.share.peerJoined();
    voices.share.handleMessage({ type: 'world_voice_hears', on: true });
    const result = await voices.speakOp({ audio_b64: btoa('RIFF'), mime: 'audio/wav', by: 'a1' });
    expect(result).toMatchObject({ seconds: 2, from: 'body', shared: true });
    expect(state.heads).toContain('agent:a1');
    voices.update();
    expect(voiceParts()).toBe(1);
    await expect(voices.speakOp({ audio_b64: '' })).rejects.toThrow('audio_b64');
    voices.set(false);
    expect(await voices.speakOp({ audio_b64: btoa('RIFF') })).toMatchObject({ muted: true });
    voices.dispose();
  });
});
