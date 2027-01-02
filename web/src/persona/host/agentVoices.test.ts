import { describe, expect, it, vi } from 'vitest';
import type { MinimalBridgePrefs, SoundProducer } from '../../minimalBridge/contracts.ts';
import { offerId } from './personaStage.ts';
import { createAgentVoices, type AgentVoicesOptions } from './agentVoices.ts';

const agent = { id: 'a1', name: 'Guppi' };

function setup(over: Partial<AgentVoicesOptions> = {}) {
  const play = vi.fn(async (_args: unknown) => ({ seconds: 1, from: 'body' as const, waiting: 0 }));
  const stopped = new Map<string, number>();
  const speech = {
    speak: vi.fn(async (_text: string, _about?: { agent?: typeof agent; convo?: string }, _voice?: string) => {}),
    speakChunks: vi.fn(
      async (
        _answer: number,
        parts: readonly string[],
        about?: { agent?: typeof agent; convo?: string },
        voice?: string,
        produce?: SoundProducer,
      ) => {
        const stopKey = about?.convo ?? about?.agent?.id ?? '';
        const before = stopped.get(stopKey) ?? 0;
        for (const part of parts) {
          if ((stopped.get(stopKey) ?? 0) !== before) return;
          if (produce) {
            const made = await produce(part);
            if ((stopped.get(stopKey) ?? 0) !== before || made === null) continue;
            if (made === 'usual') {
              if (voice === undefined) await speech.speak(part, about);
              else await speech.speak(part, about, voice);
              continue;
            }
            await play({ ...made, ...about });
          } else if (voice === undefined) {
            await speech.speak(part, about);
          } else {
            await speech.speak(part, about, voice);
          }
        }
      },
    ),
    stopSpeaking: vi.fn((key?: string) => {
      if (key !== undefined) stopped.set(key, (stopped.get(key) ?? 0) + 1);
    }),
  };
  const catalog = {
    offers: () => ({ agents: [], mcp: [], voices: [{ id: offerId('kokoro'), name: 'kokoro', voices: ['af_heart', 'am_onyx'] }] }),
    refresh: vi.fn(async () => {}),
  };
  const prefs = (): MinimalBridgePrefs => ({ tts: { protocol: 'openai-http', source: 'kokoro' } }) as MinimalBridgePrefs;
  const voices = createAgentVoices({ speech, catalog, prefs, personas: () => null, ...over });
  return { voices, speech, play };
}

describe('the voice of an agent', () => {
  it('is the usual one until it chooses, and again when it gives its own up', async () => {
    const { voices, speech } = setup();
    voices.aloud('Hi.', agent);
    expect(speech.speak).toHaveBeenLastCalledWith('Hi.', { agent }, undefined);
    expect(await voices.choose(agent, 'am_onyx')).toEqual({ voice: 'am_onyx', voices: ['af_heart', 'am_onyx'] });
    voices.aloud('Hi.', agent);
    expect(speech.speak).toHaveBeenLastCalledWith('Hi.', { agent }, 'am_onyx');
    // Another agent's is its own.
    voices.aloud('Hi.', { id: 'a2', name: 'Scout' });
    expect(speech.speak).toHaveBeenLastCalledWith('Hi.', expect.anything(), undefined);
    expect((await voices.choose(agent, '')).voice).toBeNull();
  });

  it('is cut off by a slap: what is being made is not played, and nothing more until its next turn', async () => {
    let made = (): void => {};
    const speak = vi.fn(() => new Promise<{ audio_b64: string; mime: string; req: string; ok: true }>((resolve) => (made = () => resolve({ audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true }))));
    const { voices, play, speech } = setup({ personas: () => ({ speak, voiceOffer: () => offerId('kokoro') }) });
    voices.aloud('A long story.', agent, 'c1');
    voices.hush('c1', true);
    expect(speech.stopSpeaking).toHaveBeenCalledWith('c1');
    made();
    await Promise.resolve();
    expect(play).not.toHaveBeenCalled();
    voices.aloud('And then.', agent, 'c1');
    expect(speak).toHaveBeenCalledTimes(1);
    voices.unhush('c1');
    voices.aloud('Yes, of course.', agent, 'c1');
    made();
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  });

  it('is one of those listed', async () => {
    const { voices } = setup();
    await expect(voices.choose(agent, 'nobody')).rejects.toThrow('there is no voice "nobody"');
    expect((await voices.choose(agent)).voice).toBeNull();
  });

  it('takes the place of its persona’s', async () => {
    const speak = vi.fn(async () => ({ audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const }));
    const { voices, play, speech } = setup({ personas: () => ({ speak, voiceOffer: () => offerId('kokoro') }) });
    await voices.choose({ id: 'a1', convo: 'c1' }, 'am_onyx');
    voices.aloud('Hi.', agent, 'c1');
    expect(speak).toHaveBeenCalledWith('c1', 'Hi.', 'am_onyx');
    await vi.waitFor(() => expect(play).toHaveBeenCalled());
    expect(speech.speak).not.toHaveBeenCalled();
  });

  it('is the usual one for a persona without a voice, and where its own fails', async () => {
    const without = setup({ personas: () => ({ speak: () => null, voiceOffer: () => null }) });
    without.voices.aloud('Hi.', agent, 'c1');
    expect(without.speech.speak).toHaveBeenCalledWith('Hi.', { agent, convo: 'c1' }, undefined);
    const speak = vi.fn(async () => Promise.reject(new Error('that voice is not offered')));
    const failing = setup({ personas: () => ({ speak, voiceOffer: () => 'gone' }) });
    failing.voices.aloud('Hi.', agent, 'c1');
    await vi.waitFor(() => expect(failing.speech.speak).toHaveBeenCalledWith('Hi.', { agent, convo: 'c1' }));
  });
  it('leaves one line saying why a persona’s own voice is not heard, until it works again', async () => {
    const reason = 'the program of "glados-tts" could not be started: the program "glados-wyoming.exe" was not found';
    let works = false;
    const speak = vi.fn(async () => (works ? { audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const } : Promise.reject(new Error(reason))));
    const unspoken = vi.fn();
    const { voices, speech, play } = setup({ personas: () => ({ speak, voiceOffer: () => 'glados-tts' }), unspoken });
    voices.aloud('Hi.', agent, 'c1');
    voices.aloud('Still here.', agent, 'c1');
    await vi.waitFor(() => expect(speech.speak).toHaveBeenCalledTimes(2));
    expect(unspoken).toHaveBeenCalledTimes(1);
    expect(unspoken).toHaveBeenCalledWith(`Its own voice failed, so you hear the usual one (${reason}).`, { agent, convo: 'c1' });
    works = true;
    voices.aloud('Better.', agent, 'c1');
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
    works = false;
    voices.aloud('Gone again.', agent, 'c1');
    await vi.waitFor(() => expect(unspoken).toHaveBeenCalledTimes(2));
  });

  it('tells the page that its puppet is speaking, until all of it was given over', async () => {
    const said: Array<[string, unknown]> = [];
    const ended: boolean[] = [];
    const saying = (text: string, about: unknown) => (said.push([text, about]), (voiced: boolean) => void ended.push(voiced));
    let spoken = (): void => {};
    const speech = {
      speak: vi.fn(() => new Promise<void>((resolve) => (spoken = resolve))),
      speakChunks: vi.fn(async () => {}),
      stopSpeaking: vi.fn(),
    };
    const { voices } = setup({ saying, speech });
    voices.aloud('One. Two.', agent);
    expect(said).toEqual([['One. Two.', { agent }]]);
    expect(ended).toEqual([]);
    spoken();
    await vi.waitFor(() => expect(ended).toEqual([true]));

    // A voice that fails ends it too.
    const failing = setup({
      saying,
      speech: { speak: vi.fn(async () => Promise.reject(new Error('no'))), speakChunks: vi.fn(async () => {}), stopSpeaking: vi.fn() },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    failing.voices.aloud('Lost.', agent);
    await vi.waitFor(() => expect(ended).toEqual([true, true]));

    // Where no voice is chosen nothing speaks: it is only read.
    const none = setup({ saying, prefs: () => ({}) as MinimalBridgePrefs });
    none.voices.aloud('Read me.', agent);
    await vi.waitFor(() => expect(ended).toEqual([true, true, false]));

    // A persona's own voice: until its sound was given to the page.
    const own = vi.fn(async () => ({ audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const }));
    const persona = setup({ saying, personas: () => ({ speak: own, voiceOffer: () => offerId('kokoro') }) });
    persona.voices.aloud('Mine.', agent, 'c1');
    expect(said.at(-1)).toEqual(['Mine.', { agent, convo: 'c1' }]);
    await vi.waitFor(() => expect(ended).toHaveLength(4));
    expect(persona.play).toHaveBeenCalledTimes(1);

    // One that is hushed says nothing, and is not speaking.
    persona.voices.hush('c1', true);
    persona.voices.aloud('Unsaid.', agent, 'c1');
    expect(said).toHaveLength(4);
  });

  it('pipelines persona voice chunks and cancels remaining chunks on hush', async () => {
    const reply =
      'Status report complete. All primary solar arrays are aligned and generating steady power across every sector. ' +
      'Coolant loops remain balanced within nominal tolerances after the minor repair earlier today. ' +
      'Backup communications are tested, verified, and standing by for your next instruction.';
    const synthCalls: string[] = [];
    const speak = vi.fn(async (_c: string, text: string) => {
      synthCalls.push(text);
      return { audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const };
    });
    const { voices, play, speech } = setup({ personas: () => ({ speak, voiceOffer: () => offerId('kokoro') }) });
    voices.aloud(reply, agent, 'c1');
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(4));
    expect(synthCalls[0]).toBe('Status report complete.');
    expect(synthCalls.join(' ')).toBe(reply);
    expect(speech.speak).not.toHaveBeenCalled();

    let release = (): void => {};
    const gated: string[] = [];
    const gatedSpeak = vi.fn(async (_c: string, text: string) => {
      gated.push(text);
      if (gated.length === 1) await new Promise<void>((r) => (release = r));
      return { audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const };
    });
    const hushed = setup({ personas: () => ({ speak: gatedSpeak, voiceOffer: () => offerId('kokoro') }) });
    hushed.voices.aloud(reply, agent, 'c1');
    await vi.waitFor(() => expect(gated).toHaveLength(1));
    hushed.voices.hush('c1', true);
    release();
    await Promise.resolve();
    expect(gated).toHaveLength(1);
    expect(hushed.play).not.toHaveBeenCalled();
  });

  it('falls back to the usual voice for the rest of a failed answer, then retries persona voice next answer', async () => {
    const reply =
      'First line okay. Second line is a long sentence that forces another chunk through the persona voice engine. ' +
      'Third line is another long sentence that keeps going past the chunk limit cleanly.';
    let failNow = false;
    const personaCalls: string[] = [];
    const speak = vi.fn(async (_c: string, text: string) => {
      personaCalls.push(text);
      if (failNow) throw new Error('boom');
      if (personaCalls.length === 2) {
        failNow = true;
        throw new Error('boom');
      }
      return { audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const };
    });
    const { voices, play, speech } = setup({ personas: () => ({ speak, voiceOffer: () => offerId('kokoro') }) });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    voices.aloud(reply, agent, 'c1');
    await vi.waitFor(() => expect(play.mock.calls.length + speech.speak.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(play).toHaveBeenCalledTimes(1);
    expect(speech.speak.mock.calls.length).toBeGreaterThanOrEqual(2);
    const afterFirstAnswer = personaCalls.length;
    expect(afterFirstAnswer).toBe(2);

    // Next answer retries the persona voice again.
    failNow = false;
    voices.aloud('Back again.', agent, 'c1');
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(personaCalls.length).toBe(afterFirstAnswer + 1);
  });

  it('streams chunks on push before finish, keeps saying active, cancels on hush, and defers NO_VOICE', async () => {
    const synthCalls: string[] = [];
    const ended: boolean[] = [];
    let releaseLast = (): void => {};
    const speak = vi.fn(async (_c: string, text: string) => {
      synthCalls.push(text);
      if (text === 'Second.') await new Promise<void>((r) => (releaseLast = r));
      return { audio_b64: 'AAAA', mime: 'audio/wav', req: '', ok: true as const };
    });
    const saying = () => (voiced: boolean) => void ended.push(voiced);
    const { voices, play } = setup({ saying, personas: () => ({ speak, voiceOffer: () => offerId('kokoro') }) });
    const stream = voices.beginStream(agent, 'c1');
    stream.push('First. ');
    stream.push('Sec');
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
    expect(synthCalls).toEqual(['First.']);
    expect(ended).toEqual([]);
    stream.push('ond.');
    stream.finish();
    await vi.waitFor(() => expect(synthCalls).toEqual(['First.', 'Second.']));
    expect(ended).toEqual([]);
    releaseLast();
    await vi.waitFor(() => expect(ended).toEqual([true]));

    // Hush cancels an active stream before finish flushes the tail.
    const canceled = voices.beginStream(agent, 'c1');
    canceled.push('Third. ');
    canceled.push('Not flushed');
    await vi.waitFor(() => expect(synthCalls).toContain('Third.'));
    voices.hush('c1', true);
    canceled.finish();
    await Promise.resolve();
    expect(synthCalls).not.toContain('Not flushed');

    // No voice configured: NO_VOICE / speech.speak is deferred until finish().
    const none = setup({ prefs: () => ({}) as MinimalBridgePrefs });
    const silent = none.voices.beginStream(agent, 'c2');
    silent.push('One. Two. ');
    await Promise.resolve();
    expect(none.speech.speak).not.toHaveBeenCalled();
    silent.finish();
    await vi.waitFor(() => expect(none.speech.speak).toHaveBeenCalledTimes(1));
    expect(none.speech.speak).toHaveBeenCalledWith('One. Two. ', { agent, convo: 'c2' }, undefined);
  });
});
