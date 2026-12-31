import { describe, expect, it } from 'vitest';
import type { OffersV2 } from '../persona/instances.ts';
import type { BridgeConfig } from '../world/bridgeSettings.ts';
import { serviceCatalog } from './catalog.ts';
import { personaDefaults, readStt, sharedStt } from './peer.ts';
import { createServiceStore, offerId, SERVICES_KEY, sharedOffers } from './store.ts';

const offers = (agent: string): OffersV2 => ({
  agents: [{ id: agent, name: agent, models: ['m1'] }],
  voices: [{ id: `${agent}-voice`, name: 'Voice', voices: ['heart'] }],
  mcp: [],
  room_tools: [],
});

const config: BridgeConfig = {
  facts: [],
  problem: '',
  settings: [
    { key: 'agent', label: 'Agent', value: 'opencode', options: [{ value: 'opencode', name: 'opencode' }] },
    { key: 'stt', label: 'Speech to text', value: 'off', options: [{ value: 'off', name: 'Off' }, { value: 'wyoming:mac/whisper', name: 'x' }] },
  ],
};

const memory = () => {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};

describe('services', () => {
  it('keeps what is shared, and tells the friend only that', () => {
    const storage = memory();
    const store = createServiceStore(storage);
    expect(sharedOffers(offers('oc'), store).agents).toEqual([]);
    store.share('agent', 'oc', true);
    store.rename('agent', 'oc', 'OpenCode on the Mac');
    expect(sharedOffers(offers('oc'), createServiceStore(storage)).agents).toEqual([{ id: 'oc', name: 'OpenCode on the Mac', models: ['m1'] }]);
    expect(sharedOffers(offers('oc'), store).voices).toEqual([]);
  });

  it('reads nothing as shared from storage it cannot read', () => {
    const storage = memory();
    storage.setItem(SERVICES_KEY, '{nonsense');
    expect(createServiceStore(storage).choices.shared).toEqual([]);
  });

  it('lists what each side has, without saying which computer', () => {
    const store = createServiceStore(null);
    store.setFriend({ name: 'Sam', offers: offers('theirs'), stt: [{ id: 'w', name: 'Whisper' }] });
    const list = serviceCatalog(config, store);
    expect(list.map((s) => `${s.side} ${s.kind} ${s.name}`)).toEqual([
      'mine stt whisper',
      'mine agent opencode',
      'friend stt Whisper',
      'friend tts Voice',
      'friend agent theirs',
    ]);
    // What is in use counts as the default until one is chosen.
    expect(list.find((s) => s.kind === 'agent' && s.side === 'mine')?.isDefault).toBe(true);
    store.setDefault('agent', { side: 'friend', id: 'theirs' });
    expect(serviceCatalog(config, store).filter((s) => s.kind === 'agent' && s.isDefault).map((s) => s.side)).toEqual(['friend']);
  });

  it('shares speech to text by the id both pages know it by', () => {
    const store = createServiceStore(null);
    store.share('stt', offerId('mac/whisper'), true);
    expect(sharedStt(config, store)).toEqual([{ id: offerId('mac/whisper'), name: 'mac/whisper' }]);
    expect(readStt([{ id: 'w', name: 'a\nb' }, { id: 'no spaces', name: 'x' }, 7])).toEqual([{ id: 'w', name: 'a b' }]);
  });

  it('borrows speech to text only while it is the default and still shared', () => {
    const store = createServiceStore(null);
    store.setBorrow(() => ({ push() {}, finish: async () => '', cancel() {} }));
    store.setFriend({ name: 'Sam', offers: null, stt: [{ id: 'w', name: 'Whisper' }] });
    expect(store.borrowedStt()).toBeNull();
    store.setDefault('stt', { side: 'friend', id: 'w' });
    expect(store.borrowedStt()).not.toBeNull();
    store.setFriend({ name: 'Sam', offers: null, stt: [] });
    expect(store.borrowedStt()).toBeNull();
  });

  it('starts a new persona with the player’s defaults where they are there', () => {
    const store = createServiceStore(null);
    const sides = { me: 'me', mine: offers('oc'), friend: 'sam', theirs: offers('theirs') };
    expect(personaDefaults(sides, store)).toEqual({ agent: { owner: 'me', offer: 'oc' }, voice: null });
    store.setDefault('agent', { side: 'friend', id: 'theirs', model: 'm1' });
    store.setDefault('tts', { side: 'friend', id: 'theirs-voice', voice: 'heart' });
    expect(personaDefaults(sides, store)).toEqual({
      agent: { owner: 'sam', offer: 'theirs', model: 'm1' },
      voice: { owner: 'sam', offer: 'theirs-voice', voice: 'heart' },
    });
    expect(personaDefaults({ ...sides, friend: null, theirs: null }, store).agent).toEqual({ owner: 'me', offer: 'oc' });
  });
});
