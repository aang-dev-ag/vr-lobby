import { describe, expect, it, vi } from 'vitest';
import type { MinimalBridgePrefs } from '../contracts.ts';
import { offerId } from '../personaStage.ts';
import { createAgentVoices, type AgentVoicesOptions } from './agentVoices.ts';

const agent = { id: 'a1', name: 'Guppi' };

function setup(over: Partial<AgentVoicesOptions> = {}) {
  const speech = { speak: vi.fn(async () => {}), stopSpeaking: vi.fn() };
  const catalog = {
    offers: () => ({ agents: [], mcp: [], voices: [{ id: offerId('kokoro'), name: 'kokoro', voices: ['af_heart', 'am_onyx'] }] }),
    refresh: vi.fn(async () => {}),
  };
  const prefs = (): MinimalBridgePrefs => ({ tts: { protocol: 'openai-http', source: 'kokoro' } }) as MinimalBridgePrefs;
  const play = vi.fn(async () => ({ seconds: 1, from: 'body' as const, waiting: 0 }));
  const voices = createAgentVoices({ speech, catalog, prefs, play, personas: () => null, ...over });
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
  it('shows the player why a persona’s own voice is not heard, once for the same reason', async () => {
    const speak = vi.fn(async () => Promise.reject(new Error('the program of "glados-tts" could not be started: the program "glados-wyoming.exe" was not found')));
    const tell = vi.fn();
    const { voices, speech } = setup({ personas: () => ({ speak, voiceOffer: () => 'glados-tts' }), tell });
    voices.aloud('Hi.', agent, 'c1');
    voices.aloud('Still here.', agent, 'c1');
    await vi.waitFor(() => expect(speech.speak).toHaveBeenCalledTimes(2));
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell).toHaveBeenCalledWith(
      '(My own voice is not working, so you hear the usual one: the program of "glados-tts" could not be started: the program "glados-wyoming.exe" was not found)',
      agent,
      'c1',
    );
  });

  it('shows the player why the usual voice is not heard', () => {
    const tell = vi.fn();
    const { voices } = setup({ tell });
    voices.failed(new Error('the program of "piper-tts" did not answer within 30 s'), { agent });
    expect(tell).toHaveBeenCalledWith('(You cannot hear me: the program of "piper-tts" did not answer within 30 s)', agent, undefined);
    // What nobody in the room said has nobody to say why.
    voices.failed(new Error('no'), {});
    expect(tell).toHaveBeenCalledTimes(1);
  });
});
