import { describe, expect, it, vi } from 'vitest';
import { readOffers, readPersona } from '../messages.ts';
import type { MinimalAcpHost } from '../../agents/host/acp/hostContract.ts';
import { createPersonaStage, offerId, personaOffers } from './personaStage.ts';
import { defaultPrefs } from '../../minimalBridge/storage.ts';

/** As they are named where a second computer offers them (federatedTransport.ts). */
const SOURCES = ['claude', 'mac-bridge/opencode', 'mac-bridge/antigravity', 'a-rather-long-bridge-name/antigravity'];

describe('what a persona can name of this computer', () => {
  it('is kept by the page’s own checks, also from another computer', () => {
    const prefs = { ...defaultPrefs(), tts: { protocol: 'openai-http' as const, source: 'mac-bridge/kokoro-tts', voice: 'af_heart' } };
    const offers = readOffers({ ...personaOffers(SOURCES, prefs), room_tools: [] })!;
    expect(offers.agents.map((a) => a.name)).toEqual(SOURCES);
    expect(offers.voices).toMatchObject([{ name: 'mac-bridge/kokoro-tts', voices: ['af_heart'] }]);
    expect(new Set(offers.agents.map((a) => a.id)).size).toBe(SOURCES.length);
    for (const { id } of offers.agents) {
      const persona = { id: 'p', rev: 1, name: 'P', instructions: '', agent: { owner: 'self', offer: id }, voice: { owner: 'self', offer: offers.voices[0].id }, room_tools: [], mcp: [] };
      expect(readPersona(persona)).toEqual(persona);
    }
    // A plain id is left as it is, so personas made before this still find theirs.
    expect(offerId('claude')).toBe('claude');
  });

  it('signs typed words with whoever said them', () => {
    const prompt = vi.fn(() => true);
    const heard = vi.fn(() => 0);
    const stage = createPersonaStage({ acp: { prompt } as unknown as MinimalAcpHost, heard, lost: () => {} });
    stage.say('c1', 'hi', 'Ann');
    expect(prompt).toHaveBeenLastCalledWith('hi', { convo: 'c1', said: true, player: 'friend' });
    stage.say('c1', 'mine');
    expect(prompt).toHaveBeenLastCalledWith('mine', { convo: 'c1', said: true, player: 'mine' });
    expect(heard).toHaveBeenLastCalledWith('c1', 'mine', undefined);
  });

  it('starts the agent the persona names', async () => {
    const openPersona = vi.fn(async () => 'c1');
    const acp = { providers: { providers: SOURCES.map((id) => ({ id })) }, openPersona } as unknown as MinimalAcpHost;
    const stage = createPersonaStage({ acp, heard: () => 0, lost: () => {} });
    for (const source of SOURCES) {
      const persona = { id: 'p', rev: 1, name: 'P', instructions: '', agent: { owner: 'self', offer: offerId(source) }, room_tools: [], mcp: [] };
      await stage.start({ persona, digest: 'd' }, true, {});
      expect(openPersona).toHaveBeenLastCalledWith(source, expect.anything(), true, {});
    }
  });
});
