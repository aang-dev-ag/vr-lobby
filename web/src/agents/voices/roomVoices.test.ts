import { describe, expect, it, vi } from 'vitest';
import { SPEAKING_SETTLE_MS } from '../../world/puppets/puppetSpeech.ts';
import { createRoomVoices, type RoomVoicesOptions } from './roomVoices.ts';
import { roomPlaying } from '../../ui/roomPlaying.ts';
import type { PuppetVoice, WorldVoiceMessage } from '../../world/types.ts';
import { TALK_HOLD_MAX_MS, TURN_LINGER_MS, TALK_RELEASE_MS, VOICE_FADE } from './voiceFloor.ts';
import { toBase64 } from '../../shared/bytes.ts';
import { wrapWav } from '../../speech/sounds.ts';
import { CUE_WAIT_MS } from './voiceCue.ts';
import { PAUSE_GONE_MS, PAUSE_REPEAT_MS, PAUSE_TIMEOUT_MS } from './voicePause.ts';
import { SPEAKING_REPEAT_MS, SPEAKING_TIMEOUT_MS } from './voiceShare.ts';

/** As much of an audio context as a voice needs: every sound is two seconds long. */
function fakeAudio() {
  const sources: Array<{ started: boolean; stopped: boolean; at: unknown; offset: number }> = [];
  /** Of each voice its loudness, then what lowers it under talk: where each was last sent. */
  const gains: Array<{ value: number; target: number | null }> = [];
  const node = () => ({ connect: <T>(to: T): T => to, disconnect: () => {}, gain: { value: 0, setTargetAtTime: () => {} }, positionX: { value: 0 }, positionY: { value: 0 }, positionZ: { value: 0 }, context: { currentTime: 0 } });
  const gainNode = () => {
    const gain = { value: 0, target: null as number | null, setTargetAtTime: (to: number) => (gain.target = to) };
    gains.push(gain);
    return { ...node(), gain };
  };
  const context = {
    currentTime: 0,
    destination: {},
    decodeAudioData: () => Promise.resolve({ duration: 2 }),
    createBufferSource: () => {
      const source = { ...node(), buffer: null, onended: null, started: false, stopped: false, at: null, offset: 0, start: (_when?: number, offset = 0) => ((source.offset = offset), (source.started = true)), stop: () => (source.stopped = true) };
      sources.push(source);
      return source;
    },
    createPanner: node,
    createGain: gainNode,
    createWaveShaper: node,
  };
  return { sources, gains, context, audio: { audioContext: context as unknown as AudioContext, ensureContext: () => Promise.resolve() } };
}

function room(stored: string | null = '1', more: Partial<RoomVoicesOptions> = {}) {
  const { sources, gains, context, audio } = fakeAudio();
  const sent: WorldVoiceMessage[] = [];
  const state = { stored, time: 0, heads: [] as string[], slaps: [] as unknown[], puppets: ['p1'] };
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
    hasPuppet: (puppet) => state.puppets.includes(puppet),
    slapped: (puppet, own) => state.slaps.push([puppet, own]),
    stored: { read: () => state.stored, write: (value) => (state.stored = value) },
    button: { classList: { toggle: () => {} }, textContent: '', onclick: null } as unknown as HTMLButtonElement,
    now: () => state.time,
    ...more,
  };
  const voices = createRoomVoices(options);
  const voiceParts = (): number => sent.filter((m) => m.type === 'world_voice' && m.part === 0).length;
  /** Where the fade of the n-th voice was last sent: null while it has not moved. */
  // After the first voice's two comes the gain before the limiter, made once.
  const fadeOf = (n: number): number | null => gains[n === 0 ? 1 : n * 2 + 2]?.target ?? null;
  return { voices, sources, sent, state, voiceParts, fadeOf, context };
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

  /** Two pages, each with the other as its friend; `deliver` hands over what each sent. */
  const twoRooms = () => {
    const mine = room();
    // The friend's page knows this side's puppet as one of theirs.
    const theirs = room('1', { hasPuppet: () => false, bodyOf: () => undefined, theirPuppets: () => [{ id: 'p1' }] as never });
    mine.voices.share.peerJoined();
    theirs.voices.share.peerJoined();
    const deliver = () => {
      for (const message of mine.sent.splice(0)) theirs.voices.share.handleMessage(message);
      for (const message of theirs.sent.splice(0)) mine.voices.share.handleMessage(message);
    };
    deliver();
    /** A frame on both, so long after the last. */
    const frame = (ms = 0) => {
      for (const side of [mine, theirs]) {
        side.state.time += ms;
        side.voices.update();
      }
      deliver();
    };
    /** The sound gets there, and both begin it. */
    const bothHear = () =>
      vi.waitFor(() => {
        frame();
        expect([mine.voices.agentVoice.speaking, theirs.voices.agentVoice.speaking]).toEqual([['a1'], ['their:p1']]);
      });
    return { mine, theirs, deliver, frame, bothHear };
  };

  describe('a voice that both players hear', () => {
    it('begins on neither page before the friend has it, and then on both', async () => {
      const { mine, theirs, frame, bothHear } = twoRooms();
      frame();
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      mine.voices.update();
      expect(mine.voices.agentVoice.speaking).toEqual([]);
      await bothHear();
      expect([mine.sources.length, theirs.sources.length]).toEqual([1, 1]);
      mine.voices.dispose();
      theirs.voices.dispose();
    });

    it('begins for the friend whatever their page’s own turns are', async () => {
      const { mine, theirs, frame } = twoRooms();
      frame();
      await theirs.voices.speakOp({ audio_b64: 'UklGRg==' });
      expect(theirs.voices.agentVoice.speaking).toEqual(['a1']);
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      await vi.waitFor(() => {
        frame();
        expect(theirs.voices.agentVoice.speaking).toEqual(['a1', 'their:p1']);
      });
      mine.voices.dispose();
      theirs.voices.dispose();
    });

    it('is put off here by as long as the word to begin takes to get there', async () => {
      const starts: number[] = [];
      const { voices, context, sent, state } = room();
      const make = context.createBufferSource;
      context.createBufferSource = () => {
        const source = make();
        source.start = (when = 0) => starts.push(when) > 0;
        return source;
      };
      context.currentTime = 10;
      voices.share.peerJoined();
      expect(sent).toContainEqual({ type: 'world_voice_echo', at: 0 });
      state.time = 80;
      voices.share.handleMessage({ type: 'world_voice_echo', at: 0, back: true });
      voices.share.handleMessage({ type: 'world_voice_hears', on: true, cues: true });
      await voices.speakOp({ audio_b64: 'UklGRg==' });
      voices.update();
      const voice = sent.find((m) => m.type === 'world_voice');
      voices.share.handleMessage({ type: 'world_voice_ready', actor: 'p1', say: voice?.type === 'world_voice' ? voice.say : -1 });
      expect(starts).toEqual([10.04]);
      voices.dispose();
    });

    it('is begun by the friend’s page at the moment it is given, and at once when that is over', async () => {
      const { voices, context, state } = room();
      const starts: number[] = [];
      const make = context.createBufferSource;
      context.createBufferSource = () => {
        const source = make();
        source.start = (when = 0) => starts.push(when) > 0;
        return source;
      };
      context.currentTime = 10;
      voices.share.peerJoined();
      for (const [say, at] of [[1, 1100], [2, 900]]) {
        state.time = 1000;
        voices.share.handleMessage({ type: 'world_voice', actor: `q${say}`, say, part: 0, parts: 1, data: 'UklGRg==', cued: true });
        await vi.waitFor(() => expect(voices.agentVoice.answering).toContain(`their:q${say}`));
        voices.share.handleMessage({ type: 'world_voice_start', actor: `q${say}`, say, at });
      }
      expect(starts).toEqual([10.1, 0]);
      voices.dispose();
    });

    it('is not waited for where the friend’s page is from before, has voices muted, or never has it', async () => {
      for (const hears of [{ on: true }, { on: false, cues: true }]) {
        const { voices } = room();
        voices.share.peerJoined();
        voices.share.handleMessage({ type: 'world_voice_hears', ...hears });
        await voices.speakOp({ audio_b64: 'UklGRg==' });
        expect(voices.agentVoice.speaking).toEqual(['a1']);
        voices.dispose();
      }
      const { voices, state, sent } = room();
      voices.share.peerJoined();
      voices.share.handleMessage({ type: 'world_voice_hears', on: true, cues: true });
      await voices.speakOp({ audio_b64: 'UklGRg==' });
      voices.update();
      expect(voices.agentVoice.speaking).toEqual([]);
      state.time += CUE_WAIT_MS;
      voices.update();
      expect(voices.agentVoice.speaking).toEqual(['a1']);
      // Should it come to them after all, they are told that it has begun.
      expect(sent.filter((m) => m.type === 'world_voice_start')).toHaveLength(1);
      voices.dispose();
    });

    it('is heard by the friend too when its own player mutes voices before it began', async () => {
      const { mine, theirs, frame } = twoRooms();
      frame();
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      mine.voices.set(false);
      await vi.waitFor(() => {
        frame();
        expect(theirs.voices.agentVoice.speaking).toEqual(['their:p1']);
      });
      expect(mine.sources).toHaveLength(0);
      mine.voices.dispose();
      theirs.voices.dispose();
    });

    it('reaches the friend also when it is longer than one voice may be', async () => {
      const { mine, theirs, frame } = twoRooms();
      frame();
      // Thirty seconds at 48 kHz.
      const long = wrapWav(48_000, 2, 1, new Uint8Array(30 * 96_000));
      const said = await mine.voices.speakOp({ audio_b64: toBase64(long) });
      expect(said).toMatchObject({ shared: true, seconds: 4 });
      for (let i = 0; i < 400 && theirs.sources.length === 0; i++) {
        frame(16);
        await Promise.resolve();
      }
      await vi.waitFor(() => {
        frame(16);
        expect(theirs.voices.agentVoice.speaking).toEqual(['their:p1']);
      });
      expect(mine.voices.agentVoice.speaking).toEqual(['a1']);
      mine.voices.dispose();
      theirs.voices.dispose();
    });
  });

  it('lowers the agent’s voice while its player holds the talk control or is heard, and never stops it', async () => {
    const { voices, sources, state, fadeOf } = room();
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    /** Frames for so long, with these signs of talk. */
    const frames = (ms: number, signs: { held: boolean; heard: boolean }) => {
      for (let t = 0; t < ms; t += 50) {
        voices.update(signs);
        state.time += 50;
      }
      voices.update(signs);
    };
    // A cough: nothing moves.
    frames(VOICE_FADE.onsetMs - 50, { held: false, heard: true });
    frames(VOICE_FADE.holdMs, { held: false, heard: false });
    expect(fadeOf(0)).toBeNull();
    // Talk that goes on.
    frames(VOICE_FADE.onsetMs, { held: true, heard: false });
    expect(fadeOf(0)).toBe(VOICE_FADE.lowGain);
    expect(sources[0].stopped).toBe(false);
    expect(voices.agentVoice.speaking).toEqual(['a1']);
    // A breath: it stays low. Then quiet for long enough: it comes back.
    state.time += VOICE_FADE.holdMs - 1;
    voices.update({ held: false, heard: false });
    expect(fadeOf(0)).toBe(VOICE_FADE.lowGain);
    state.time += 1;
    voices.update({ held: false, heard: false });
    expect(fadeOf(0)).toBe(1);
    expect(sources).toHaveLength(1);
    voices.dispose();
  });

  it('counts as sounding in the room, for the friend’s PC sound, only talk and a voice that plays now', async () => {
    const { voices, state } = room();
    const frames = (ms: number, heard: boolean) => {
      for (let t = 0; t < ms; t += 50) {
        voices.update({ held: false, heard });
        state.time += 50;
      }
      voices.update({ held: false, heard });
    };
    // A breath or a cough at an open microphone is not talk.
    frames(VOICE_FADE.onsetMs - 50, true);
    expect(roomPlaying()).toBeNull();
    frames(VOICE_FADE.holdMs, false);
    // Talk is, once it goes on, and over a breath between two sentences.
    frames(VOICE_FADE.onsetMs, true);
    expect(roomPlaying()).toBe('your voice');
    frames(VOICE_FADE.holdMs - 100, false);
    expect(roomPlaying()).toBe('your voice');
    frames(200, false);
    expect(roomPlaying()).toBeNull();
    // What a microphone hears without end is noise: it stops counting, until it has been quiet.
    frames(VOICE_FADE.maxMs + 100, true);
    expect(roomPlaying()).toBeNull();
    frames(60_000, true);
    expect(roomPlaying()).toBeNull();
    frames(VOICE_FADE.holdMs + 50, false);

    // An agent's voice counts while it plays, and not while it is held in the middle of what it says.
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(roomPlaying()).toBe('an agent’s voice');
    voices.pressPause('p1', true);
    expect(voices.voiceOf('p1', true)).toBe('paused');
    expect(roomPlaying()).toBeNull();
    voices.pressPause('p1', true);
    expect(roomPlaying()).toBe('an agent’s voice');
    voices.dispose();
    expect(roomPlaying()).toBeNull();
  });

  it('lowers it on the friend’s page for the same talk, from the voice that arrives there', async () => {
    const { mine, theirs, deliver, bothHear } = twoRooms();
    await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
    await bothHear();
    /** This side's player talks: their page hears the microphone, the friend's the voice that arrives. */
    const talk = (on: boolean, ms: number) => {
      mine.state.time += ms;
      theirs.state.time += ms;
      mine.voices.update({ held: false, heard: on });
      theirs.voices.update({ held: false, heard: false, friend: on ? 0.2 : 0 });
      deliver();
    };
    for (let t = 0; t <= VOICE_FADE.onsetMs; t += 50) talk(true, 50);
    expect([mine.fadeOf(0), theirs.fadeOf(0)]).toEqual([VOICE_FADE.lowGain, VOICE_FADE.lowGain]);
    expect([mine.voices.agentVoice.speaking, theirs.voices.agentVoice.speaking]).toEqual([['a1'], ['their:p1']]);
    // A voice that arrives a little quieter than where it began is still that voice.
    theirs.voices.update({ held: false, heard: false, friend: (VOICE_FADE.friendOn + VOICE_FADE.friendOff) / 2 });
    talk(false, VOICE_FADE.holdMs - 1);
    expect([mine.fadeOf(0), theirs.fadeOf(0)]).toEqual([VOICE_FADE.lowGain, VOICE_FADE.lowGain]);
    talk(false, 1);
    expect([mine.fadeOf(0), theirs.fadeOf(0)]).toEqual([1, 1]);
    mine.voices.dispose();
    theirs.voices.dispose();
  });

  it('says again that its player talks; an answer does not begin then, on either page, and not for ever', async () => {
    const { voices, sent, state } = room();
    voices.share.peerJoined();
    const said = () => sent.flatMap((m) => (m.type === 'world_speaking' ? [m.on] : []));
    voices.update({ held: true, heard: false });
    voices.update({ held: true, heard: false });
    expect(said()).toEqual([true]);
    state.time = SPEAKING_REPEAT_MS;
    voices.update({ held: true, heard: false });
    expect(said()).toEqual([true, true]);
    // This player still talks: what the agent begins to say waits.
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(voices.agentVoice.speaking).toEqual([]);
    state.time += TALK_RELEASE_MS;
    voices.update({ held: false, heard: false });
    voices.update({ held: false, heard: false });
    expect(said()).toEqual([true, true, false]);
    expect(voices.agentVoice.speaking).toEqual(['a1']);
    voices.agentVoice.stop();

    // The friend talks, and then nothing more comes of them.
    voices.share.handleMessage({ type: 'world_speaking', on: true });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(voices.agentVoice.speaking).toEqual([]);
    state.time += SPEAKING_TIMEOUT_MS;
    voices.update();
    expect(voices.agentVoice.speaking).toEqual(['a1']);
    voices.agentVoice.stop();

    // A microphone that hears something without end is not waited for.
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    voices.agentVoice.stop();
    for (let t = 0; t <= TALK_HOLD_MAX_MS + 1000; t += 500) {
      state.time += 500;
      voices.update({ held: false, heard: true });
    }
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(voices.agentVoice.speaking).toEqual(['a1']);
    voices.dispose();
  });

  describe('the pause button', () => {
    it('is over a puppet while its agent gives an answer, on both pages, and not otherwise', async () => {
      const { mine, theirs, frame, bothHear } = twoRooms();
      expect(mine.voices.pauseButton('p1', true)).toBeNull();
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      await bothHear();
      frame();
      expect(mine.voices.pauseButton('p1', true)).toBe('pause');
      expect(theirs.voices.pauseButton('p1', false)).toBe('pause');
      // Not over the other side's of the same name, nor over one that says nothing.
      expect(mine.voices.pauseButton('p1', false)).toBeNull();
      expect(mine.voices.pauseButton('p2', true)).toBeNull();
      mine.voices.agentVoice.stop();
      theirs.voices.agentVoice.stop();
      frame();
      expect([mine.voices.pauseButton('p1', true), theirs.voices.pauseButton('p1', false)]).toEqual([null, null]);
    });

    it.each(['its own player', 'the friend'])('holds the voice on both pages when %s presses it, and lets it go on from where it was', async (who) => {
      const { mine, theirs, frame, bothHear } = twoRooms();
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      await bothHear();
      mine.context.currentTime = 0.7;
      theirs.context.currentTime = 0.5;
      const press = () => (who === 'the friend' ? theirs.voices.pressPause('p1', false) : mine.voices.pressPause('p1', true));
      press();
      frame();
      expect([mine.voices.agentVoice.speaking, theirs.voices.agentVoice.speaking]).toEqual([[], []]);
      expect([mine.voices.pauseButton('p1', true), theirs.voices.pauseButton('p1', false)]).toEqual(['resume', 'resume']);

      // What the agent goes on to say meanwhile waits behind it, on both.
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      // Held for long: it stays so, and its owner's page goes on saying so.
      for (let i = 0; i < 60; i++) frame(1000);
      await vi.waitFor(() => expect(theirs.voices.agentVoice.answering).toEqual(['their:p1']));
      expect([mine.sources.length, theirs.sources.length]).toEqual([1, 1]);
      expect([mine.voices.pauseButton('p1', true), theirs.voices.pauseButton('p1', false)]).toEqual(['resume', 'resume']);

      press();
      await bothHear();
      // Both from where the page it belongs to had got to; it began 20 ms after it was told to.
      expect(mine.sources[1].offset).toBeCloseTo(0.68);
      expect(theirs.sources[1].offset).toBeCloseTo(0.68);
      expect([mine.voices.pauseButton('p1', true), theirs.voices.pauseButton('p1', false)]).toEqual(['pause', 'pause']);
      mine.voices.dispose();
      theirs.voices.dispose();
    });

    it('lets a friend’s puppet go on of which nothing more is said, and one that the other player lets go', async () => {
      const { mine, theirs, frame } = twoRooms();
      mine.voices.pressPause('p1', true);
      frame();
      expect(theirs.voices.pauseButton('p1', false)).toBe('resume');
      // Nothing more arrives of it.
      theirs.state.time += PAUSE_TIMEOUT_MS;
      theirs.voices.update();
      expect(theirs.voices.pauseButton('p1', false)).toBeNull();
      // It is said again, so a page that forgot hears of it.
      frame(PAUSE_REPEAT_MS);
      expect(theirs.voices.pauseButton('p1', false)).toBe('resume');
      mine.voices.pressPause('p1', true);
      frame();
      expect([mine.voices.pauseButton('p1', true), theirs.voices.pauseButton('p1', false)]).toEqual([null, null]);
    });

    it('ends with a slap, and with the puppet leaving: nothing held is said from nowhere', async () => {
      const { voices, state, sources } = room();
      await voices.speakOp({ audio_b64: 'UklGRg==' });
      voices.pressPause('p1', true);
      voices.slap('p1', true);
      voices.update();
      expect(voices.pauseButton('p1', true)).toBeNull();

      await voices.speakOp({ audio_b64: 'UklGRg==' });
      voices.pressPause('p1', true);
      state.puppets = [];
      voices.update();
      state.time += PAUSE_GONE_MS - 1;
      voices.update();
      expect(voices.pauseButton('p1', true)).toBe('resume');
      state.time += 1;
      voices.update();
      expect(voices.pauseButton('p1', true)).toBeNull();
      expect(voices.agentVoice.answering).toEqual([]);
      expect(sources).toHaveLength(2);
      voices.dispose();
    });

    it('is handed, with what is held, to the build that takes the page over', async () => {
      const before = room();
      await before.voices.speakOp({ audio_b64: 'UklGRg==' });
      await before.voices.speakOp({ audio_b64: 'UklGRg==' });
      before.context.currentTime = 0.9;
      before.voices.pressPause('p1', true);
      const handed = before.voices.handOver();
      before.voices.dispose();

      const after = room('1', { handed });
      after.voices.share.peerJoined();
      after.voices.update();
      expect(after.voices.pauseButton('p1', true)).toBe('resume');
      expect(after.voices.agentVoice.speaking).toEqual([]);
      // The friend is told again.
      expect(after.sent).toContainEqual({ type: 'world_voice_pause', actor: 'p1', on: true });
      after.voices.pressPause('p1', true);
      expect(after.voices.agentVoice.speaking).toEqual(['a1']);
      expect(after.sources[0].offset).toBeCloseTo(0.9);
      after.voices.dispose();
    });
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

describe('whether a puppet is speaking, for scripts and agents', () => {
  const agent = { id: 'a1' };
  /** A room that writes down each change of a puppet's voice. */
  const watched = (stored: string | null = '1', more: Partial<RoomVoicesOptions> = {}) => {
    const changes: Array<[string, boolean, PuppetVoice]> = [];
    const made = room(stored, { voiceChanged: (puppet, own, voice) => changes.push([puppet, own, voice]), ...more });
    /** A frame, so long after the last. */
    const frame = (ms = 0): PuppetVoice => {
      made.state.time += ms;
      made.voices.update();
      return made.voices.voiceOf('p1', true);
    };
    /** The n-th sound comes to its end. */
    const ends = (n: number): void => (made.sources[n] as unknown as { onended: () => void }).onended();
    return { ...made, changes, frame, ends };
  };
  /** Two seconds of sound that says so in its header, as base64. */
  const WAV = (() => {
    const bytes = new Uint8Array(44 + 16);
    const view = new DataView(bytes.buffer);
    bytes.set([82, 73, 70, 70], 0);
    bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
    view.setUint32(16, 16, true);
    view.setUint32(28, 8, true);
    bytes.set([100, 97, 116, 97], 36);
    view.setUint32(40, 16, true);
    return btoa(String.fromCharCode(...bytes));
  })();

  it('is on through an answer of several sentences, the gaps between them included', async () => {
    const { voices, changes, frame, ends } = watched();
    expect(frame()).toBe('silent');
    const done = voices.saying('One. Two. Three.', { agent });
    // Its voice is being made.
    expect(voices.voiceOf('p1', true)).toBe('queued');
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(frame(16)).toBe('speaking');
    ends(0);
    // Nothing is heard, and the next sentence is not there yet.
    expect(frame(2500)).toBe('speaking');
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    done(true);
    expect(frame(16)).toBe('speaking');
    ends(1);
    expect(frame(16)).toBe('speaking');
    ends(2);
    expect(frame(SPEAKING_SETTLE_MS - 1)).toBe('speaking');
    expect(frame(1)).toBe('silent');
    expect(changes).toEqual([
      ['p1', true, 'queued'],
      ['p1', true, 'speaking'],
      ['p1', true, 'silent'],
    ]);
    voices.dispose();
  });

  it('is paused while a player holds the puppet, and speaking again when it is let go', async () => {
    const { voices, changes, frame, ends } = watched();
    voices.saying('A long story.', { agent })(true);
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(frame()).toBe('speaking');
    voices.pressPause('p1', true);
    expect(voices.voiceOf('p1', true)).toBe('paused');
    expect(frame(600_000)).toBe('paused');
    voices.pressPause('p1', true);
    expect(voices.voiceOf('p1', true)).toBe('speaking');
    ends(1);
    ends(2);
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');
    expect(changes.map(([, , voice]) => voice)).toEqual(['queued', 'speaking', 'paused', 'speaking', 'silent']);
    voices.dispose();
  });

  it('is queued behind the turn of an agent that stands beside it', async () => {
    const who = (args: Record<string, unknown>): string => String(args.by ?? args.convo);
    const { voices, state, frame, ends } = watched('1', { callerOf: (args) => ({ by: who(args) }), bodyOf: (args) => (who(args) === 'a1' ? 'p1' : 'p2') });
    state.puppets.push('p2');
    voices.saying('First.', { agent: { id: 'a2' } })(true);
    await voices.speakOp({ audio_b64: 'UklGRg==', by: 'a2' });
    voices.saying('Second.', { agent })(true);
    await voices.speakOp({ audio_b64: 'UklGRg==', by: 'a1' });
    expect(frame()).toBe('queued');
    expect(voices.voiceOf('p2', true)).toBe('speaking');
    ends(0);
    expect(frame(TURN_LINGER_MS + 1)).toBe('speaking');
    expect(voices.voiceOf('p2', true)).toBe('silent');
    ends(1);
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');
    voices.dispose();
  });

  it('lasts as long as the sound is where this player has voices muted', async () => {
    const { voices, sources, frame } = watched('0');
    const done = voices.saying('Not heard here.', { agent });
    expect(await voices.speakOp({ audio_b64: WAV })).toEqual({ muted: true, shared: false, seconds: 2 });
    done(true);
    expect(sources).toHaveLength(0);
    expect(frame()).toBe('speaking');
    expect(frame(1999)).toBe('speaking');
    expect(frame(1 + SPEAKING_SETTLE_MS)).toBe('silent');
    voices.dispose();
  });

  it('lasts as long as it takes to read where nothing speaks', () => {
    const { voices, frame } = watched();
    voices.saying('x'.repeat(45), { agent })(false);
    expect(frame()).toBe('speaking');
    expect(frame(2999)).toBe('speaking');
    expect(frame(1 + SPEAKING_SETTLE_MS)).toBe('silent');
    voices.dispose();
  });

  it('ends when a line cannot be played, and at once at a slap', async () => {
    const { voices, changes, frame } = watched();
    const failed = voices.saying('Never heard.', { agent });
    await expect(voices.speakOp({ audio_b64: '***' })).rejects.toThrow('base64');
    failed(true);
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');

    const more = voices.saying('A long story. And more.', { agent });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(frame()).toBe('speaking');
    voices.slap('p1', true);
    expect(frame()).toBe('silent');
    // What its voice was still making is dropped by the slap, and says so late.
    more(true);
    expect(frame(16)).toBe('silent');
    expect(changes.map(([, , voice]) => voice)).toEqual(['queued', 'silent', 'queued', 'speaking', 'silent']);
    voices.dispose();
  });

  it('ends for a puppet that leaves in the middle of its answer', async () => {
    let body: string | undefined = 'p1';
    const { voices, changes, frame } = watched('1', { bodyOf: () => body });
    voices.saying('Goodbye.', { agent });
    await voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(frame()).toBe('speaking');
    body = undefined;
    expect(frame(16)).toBe('silent');
    expect(changes.at(-1)).toEqual(['p1', true, 'silent']);
    voices.dispose();
  });

  it('is told to the friend’s page, whether or not they hear it', async () => {
    for (const hears of ['1', '0']) {
      const mine = watched();
      const theirs = watched(hears, { hasPuppet: () => false, bodyOf: () => undefined, theirPuppets: () => [{ id: 'p1' }] as never });
      mine.voices.share.peerJoined();
      theirs.voices.share.peerJoined();
      const frame = (ms = 0): PuppetVoice => {
        mine.frame(ms);
        for (const message of mine.sent.splice(0)) theirs.voices.share.handleMessage(message);
        theirs.frame(ms);
        for (const message of theirs.sent.splice(0)) mine.voices.share.handleMessage(message);
        return theirs.voices.voiceOf('p1', false);
      };
      frame();
      const done = mine.voices.saying('Hello, both.', { agent });
      expect(frame()).toBe('queued');
      await mine.voices.speakOp({ audio_b64: 'UklGRg==' });
      done(true);
      await vi.waitFor(() => expect(frame(16)).toBe('speaking'));
      // The sound itself has arrived, where they listen.
      expect(theirs.sources).toHaveLength(hears === '1' ? 1 : 0);
      mine.voices.pressPause('p1', true);
      expect(frame(16)).toBe('paused');
      mine.voices.pressPause('p1', true);
      expect(frame(16)).toBe('speaking');
      mine.ends(1);
      frame(SPEAKING_SETTLE_MS);
      // What they heard of it themselves has ended too.
      theirs.sources.forEach((_, n) => theirs.ends(n));
      expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');
      expect(theirs.changes.map(([puppet, own, voice]) => `${puppet}:${own}:${voice}`)).toEqual(['p1:false:queued', 'p1:false:speaking', 'p1:false:paused', 'p1:false:speaking', 'p1:false:silent']);
      // This side's puppet of the same id is another one.
      expect(theirs.voices.voiceOf('p1', true)).toBe('silent');
      mine.voices.dispose();
      theirs.voices.dispose();
    }
  });

  it('is paused again after a live update for a puppet that was held, and says so anew', async () => {
    const before = watched();
    before.voices.saying('A long story.', { agent })(true);
    await before.voices.speakOp({ audio_b64: 'UklGRg==' });
    await before.voices.speakOp({ audio_b64: 'UklGRg==' });
    before.frame();
    before.voices.pressPause('p1', true);
    const handed = before.voices.handOver();
    before.voices.dispose();

    const after = watched('1', { handed });
    after.voices.share.peerJoined();
    expect(after.frame()).toBe('paused');
    expect(after.changes).toEqual([['p1', true, 'paused']]);
    expect(after.sent).toContainEqual({ type: 'world_voice_state', actor: 'p1', voice: 'paused' });
    after.voices.pressPause('p1', true);
    expect(after.voices.voiceOf('p1', true)).toBe('speaking');
    after.voices.dispose();
  });

  it('is over after a live update for one that was not held: its sound went with the build before', async () => {
    const before = watched();
    before.voices.saying('Cut short.', { agent });
    await before.voices.speakOp({ audio_b64: 'UklGRg==' });
    expect(before.frame()).toBe('speaking');
    const handed = before.voices.handOver();
    before.voices.dispose();
    const after = watched('1', { handed });
    expect(after.frame()).toBe('silent');
    expect(after.changes).toEqual([]);
    after.voices.dispose();
  });
});
