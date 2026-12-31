import { describe, expect, it } from 'vitest';
import {
  PuppetSpeech,
  READ_MAX_MS,
  READ_MIN_MS,
  SPEAKING_SETTLE_MS,
  SPEAKING_STALL_MS,
  UNHEARD_SOUND_S,
  VOICE_STATE_REPEAT_MS,
  VOICE_STATE_TIMEOUT_MS,
  puppetVoiceEvent,
  puppetVoiceFields,
  readingMs,
  wavSeconds,
  type PuppetVoice,
  type Sounding,
} from './puppetSpeech.ts';
import type { WorldVoiceMessage } from './types.ts';

/** A page's sound and puppets, as the test sets them: agent `a1` has the body `p1`, `a2` has `p2`. */
function page() {
  const state = {
    time: 0,
    sound: new Map<string, Sounding>(),
    bodies: new Map([
      ['a1', 'p1'],
      ['a2', 'p2'],
    ]),
    held: new Set<string>(),
  };
  const sent: WorldVoiceMessage[] = [];
  const changes: Array<[string, boolean, PuppetVoice]> = [];
  const speech = new PuppetSpeech({
    now: () => state.time,
    soundOf: (who) => state.sound.get('agent' in who ? who.agent : `their:${who.their}`) ?? null,
    sounding: () => {
      const keys = [...state.sound].filter(([, sound]) => sound !== null).map(([key]) => key);
      return { agents: keys.filter((key) => !key.startsWith('their:')), theirs: keys.filter((key) => key.startsWith('their:')).map((key) => key.slice(6)) };
    },
    bodyOf: (key) => state.bodies.get(key),
    isHeld: (puppet, own) => state.held.has(`${own ? 'own' : 'their'}:${puppet}`),
    send: (message) => sent.push(message),
    changed: (puppet, own, voice) => changes.push([puppet, own, voice]),
  });
  /** A frame, so long after the last. */
  const frame = (ms = 0): PuppetVoice => {
    state.time += ms;
    speech.update();
    return speech.voiceOf('p1', true);
  };
  return { speech, state, sent, changes, frame };
}

describe('whether a puppet is speaking', () => {
  it('is on from when its words are taken until its last sound is over, through the gaps between sentences', () => {
    const { speech, state, changes, frame } = page();
    expect(frame()).toBe('silent');
    const done = speech.accept('a1', 'One. Two. Three.');
    // The voice is being made: nothing is heard yet.
    expect(frame()).toBe('queued');
    state.sound.set('a1', 'playing');
    expect(frame(400)).toBe('speaking');
    // A gap: the first sentence is over and the second is still being made.
    state.sound.set('a1', null);
    expect(frame(3000)).toBe('speaking');
    state.sound.set('a1', 'playing');
    expect(frame(100)).toBe('speaking');
    // The last was given to the page, and is heard.
    done(true);
    expect(frame(1000)).toBe('speaking');
    state.sound.set('a1', null);
    expect(frame(SPEAKING_SETTLE_MS - 1)).toBe('speaking');
    expect(frame(1)).toBe('silent');
    expect(changes).toEqual([
      ['p1', true, 'queued'],
      ['p1', true, 'speaking'],
      ['p1', true, 'silent'],
    ]);
  });

  it('goes on into what it says next at once, and is one speaking', () => {
    const { speech, state, changes, frame } = page();
    speech.accept('a1', 'Let me look.')(true);
    state.sound.set('a1', 'playing');
    frame();
    state.sound.set('a1', null);
    frame(SPEAKING_SETTLE_MS - 100);
    const done = speech.accept('a1', 'Here it is.');
    expect(frame(SPEAKING_SETTLE_MS)).toBe('speaking');
    done(true);
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');
    expect(changes.map(([, , voice]) => voice)).toEqual(['speaking', 'silent']);
  });

  it('is paused while a player holds the puppet, with what it has still to say', () => {
    const { speech, state, frame } = page();
    speech.accept('a1', 'A long story.')(true);
    state.sound.set('a1', 'playing');
    expect(frame()).toBe('speaking');
    state.held.add('own:p1');
    state.sound.set('a1', 'waiting');
    expect(frame(100)).toBe('paused');
    // However long: a held puppet has not stalled.
    expect(frame(SPEAKING_STALL_MS * 3)).toBe('paused');
    state.held.delete('own:p1');
    state.sound.set('a1', 'playing');
    expect(frame(100)).toBe('speaking');
    // Held with nothing left to say, it is silent.
    state.sound.set('a1', null);
    state.held.add('own:p1');
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');
  });

  it('is queued while it waits for another agent’s turn', () => {
    const { speech, state, frame } = page();
    speech.accept('a2', 'First.')(true);
    speech.accept('a1', 'Second.')(true);
    state.sound.set('a2', 'playing');
    state.sound.set('a1', 'waiting');
    expect(frame()).toBe('queued');
    expect(speech.voiceOf('p2', true)).toBe('speaking');
    state.sound.set('a2', null);
    state.sound.set('a1', 'playing');
    expect(frame(SPEAKING_SETTLE_MS)).toBe('speaking');
    expect(speech.voiceOf('p2', true)).toBe('silent');
  });

  it('lasts as long as the sound is where it is not heard here, and stands still while held', () => {
    const { speech, state, frame } = page();
    const done = speech.accept('a1', 'One. Two.');
    speech.unheard('a1', 2);
    expect(frame()).toBe('speaking');
    // The next sentence is made shortly before the first would end.
    frame(1500);
    speech.unheard('a1', 3);
    done(true);
    expect(frame(3000)).toBe('speaking');
    state.held.add('own:p1');
    expect(frame(60_000)).toBe('paused');
    state.held.delete('own:p1');
    expect(frame(400)).toBe('speaking');
    expect(frame(100 + SPEAKING_SETTLE_MS)).toBe('silent');
  });

  it('takes a sound that does not say how long it is for a few seconds', () => {
    const { speech, frame } = page();
    speech.accept('a1', 'Hm.')(true);
    speech.unheard('a1', null);
    expect(frame(UNHEARD_SOUND_S * 1000 - 1)).toBe('speaking');
    expect(frame(1 + SPEAKING_SETTLE_MS)).toBe('silent');
  });

  it('lasts as long as it takes to read where nothing speaks', () => {
    const { speech, frame } = page();
    const text = 'x'.repeat(60);
    expect(readingMs(text)).toBe(4000);
    expect(readingMs('Hi.')).toBe(READ_MIN_MS);
    expect(readingMs('x'.repeat(5000))).toBe(READ_MAX_MS);
    speech.accept('a1', text)(false);
    expect(frame()).toBe('speaking');
    expect(frame(3999)).toBe('speaking');
    expect(frame(1 + SPEAKING_SETTLE_MS)).toBe('silent');
  });

  it('ends when a line fails or is dropped, and at once when it is cut off', () => {
    const { speech, state, frame } = page();
    const failed = speech.accept('a1', 'Never heard.');
    expect(frame()).toBe('queued');
    failed(true);
    // Called twice, it counts once.
    failed(true);
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');

    const cut = speech.accept('a1', 'A long story. And more.');
    state.sound.set('a1', 'playing');
    expect(frame()).toBe('speaking');
    state.sound.set('a1', null);
    speech.cut((key) => key === 'a1');
    expect(frame()).toBe('silent');
    // What was taken before the cut no longer counts, and what comes after does.
    const next = speech.accept('a1', 'Sorry.');
    cut(true);
    expect(frame()).toBe('queued');
    next(true);
    expect(frame(SPEAKING_SETTLE_MS)).toBe('silent');
  });

  it('never stays on: a sound that does not end is done after a while', () => {
    const { speech, state, frame } = page();
    speech.accept('a1', 'Stuck.')(true);
    state.sound.set('a1', 'playing');
    expect(frame()).toBe('speaking');
    expect(frame(SPEAKING_STALL_MS - 1)).toBe('speaking');
    expect(frame(1)).toBe('silent');
    // It moves again: it speaks again.
    state.sound.set('a1', 'waiting');
    expect(frame(10)).toBe('speaking');
  });

  it('ends for a puppet that is removed in the middle', () => {
    const { speech, state, changes, sent, frame } = page();
    speech.accept('a1', 'Goodbye.');
    state.sound.set('a1', 'playing');
    expect(frame()).toBe('speaking');
    state.bodies.delete('a1');
    expect(frame(16)).toBe('silent');
    expect(changes.at(-1)).toEqual(['p1', true, 'silent']);
    expect(sent.at(-1)).toEqual({ type: 'world_voice_state', actor: 'p1', voice: 'silent' });
  });

  it('tells the friend on each change, and again while it lasts', () => {
    const { speech, state, sent, frame } = page();
    speech.accept('a1', 'Hello.')(true);
    state.sound.set('a1', 'playing');
    frame();
    expect(sent).toEqual([{ type: 'world_voice_state', actor: 'p1', voice: 'speaking' }]);
    frame(VOICE_STATE_REPEAT_MS - 1);
    expect(sent).toHaveLength(1);
    frame(1);
    expect(sent).toHaveLength(2);
    // A friend who has just come is told at the next frame.
    speech.peerJoined();
    frame(1);
    expect(sent).toHaveLength(3);
    state.sound.set('a1', null);
    frame(SPEAKING_SETTLE_MS);
    expect(sent.at(-1)).toEqual({ type: 'world_voice_state', actor: 'p1', voice: 'silent' });
    frame(VOICE_STATE_REPEAT_MS * 2);
    expect(sent).toHaveLength(4);
  });

  it('takes a friend’s puppet as their page says, and as silent when nothing more is said', () => {
    const { speech, state, changes, frame } = page();
    speech.handle({ type: 'world_voice_state', actor: 'q1', voice: 'queued' });
    frame();
    expect(speech.voiceOf('q1', false)).toBe('queued');
    // The same id of this side's is another puppet.
    expect(speech.voiceOf('q1', true)).toBe('silent');
    speech.handle({ type: 'world_voice_state', actor: 'q1', voice: 'speaking' });
    frame(100);
    expect(speech.voiceOf('q1', false)).toBe('speaking');
    speech.handle({ type: 'world_voice_state', actor: 'q1', voice: 'paused' });
    frame(100);
    expect(speech.voiceOf('q1', false)).toBe('paused');
    speech.handle({ type: 'world_voice_state', actor: 'q1', voice: 'speaking' });
    frame(VOICE_STATE_TIMEOUT_MS - 1);
    expect(speech.voiceOf('q1', false)).toBe('speaking');
    frame(1);
    expect(speech.voiceOf('q1', false)).toBe('silent');
    expect(changes.map(([puppet, own, voice]) => `${puppet}:${own}:${voice}`)).toEqual(['q1:false:queued', 'q1:false:speaking', 'q1:false:paused', 'q1:false:speaking', 'q1:false:silent']);

    // Their page said it is done, and the last of its sound is still heard here.
    speech.handle({ type: 'world_voice_state', actor: 'q1', voice: 'speaking' });
    state.sound.set('their:q1', 'playing');
    frame();
    speech.handle({ type: 'world_voice_state', actor: 'q1', voice: 'silent' });
    frame(300);
    expect(speech.voiceOf('q1', false)).toBe('speaking');
    state.sound.set('their:q1', null);
    frame(SPEAKING_SETTLE_MS);
    expect(speech.voiceOf('q1', false)).toBe('silent');
  });

  it('knows a puppet of an older friend’s page by its sound alone, and forgets theirs when they leave', () => {
    const { speech, state, frame } = page();
    state.sound.set('their:q1', 'waiting');
    frame();
    expect(speech.voiceOf('q1', false)).toBe('queued');
    state.sound.set('their:q1', 'playing');
    frame(100);
    expect(speech.voiceOf('q1', false)).toBe('speaking');
    state.held.add('their:q1');
    frame(100);
    expect(speech.voiceOf('q1', false)).toBe('paused');
    state.held.delete('their:q1');
    state.sound.set('their:q1', null);
    frame(SPEAKING_SETTLE_MS);
    expect(speech.voiceOf('q1', false)).toBe('silent');

    speech.handle({ type: 'world_voice_state', actor: 'q2', voice: 'speaking' });
    frame();
    expect(speech.voiceOf('q2', false)).toBe('speaking');
    speech.peerClosed();
    frame();
    expect(speech.voiceOf('q2', false)).toBe('silent');
  });

  it('finds what was held through a live update by its sound', () => {
    const { state, frame } = page();
    state.sound.set('a1', 'waiting');
    state.held.add('own:p1');
    expect(frame()).toBe('paused');
    state.held.delete('own:p1');
    state.sound.set('a1', 'playing');
    expect(frame(100)).toBe('speaking');
  });

  it('reads the length of a WAV from its header', () => {
    const wav = (seconds: number, said = seconds): Uint8Array => {
      const bytes = new Uint8Array(44 + seconds * 32_000);
      const view = new DataView(bytes.buffer);
      bytes.set([82, 73, 70, 70], 0);
      bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
      view.setUint32(16, 16, true);
      view.setUint32(24, 16_000, true);
      view.setUint32(28, 32_000, true);
      bytes.set([100, 97, 116, 97], 36);
      view.setUint32(40, said * 32_000, true);
      return bytes;
    };
    expect(wavSeconds(wav(2))).toBe(2);
    // One that was streamed says a length it did not know.
    expect(wavSeconds(wav(3, 0xffff))).toBe(3);
    expect(wavSeconds(Uint8Array.from([73, 68, 51, 4]))).toBeNull();
    expect(wavSeconds(new Uint8Array(100))).toBeNull();
  });

  it('is told to scripts and agents as two fields and one event', () => {
    expect(puppetVoiceFields('silent')).toEqual({ speaking: false, voice: 'silent' });
    expect(puppetVoiceFields('queued')).toEqual({ speaking: true, voice: 'queued' });
    expect(puppetVoiceFields('paused')).toEqual({ speaking: true, voice: 'paused' });
    expect(puppetVoiceEvent('p1', 1, 'speaking')).toEqual({ name: 'puppet_voice', peer_id: 1, data: { puppet: 'p1', voice: 'speaking', speaking: true } });
  });
});
