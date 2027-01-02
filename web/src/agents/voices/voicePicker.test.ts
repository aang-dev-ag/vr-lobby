import { describe, expect, it } from 'vitest';
import type { VoiceState } from '../linkFrames.ts';
import type { VoiceBody } from './choices.ts';
import { NO_VOICE_LINK, type VoiceLink } from './voiceLink.ts';
import { createVoicePicker, type VoicePickerPage } from './voicePicker.ts';

const scout: VoiceBody = { puppet: 'p1', home: 'convo:abc', name: 'Scout' };
const builder: VoiceBody = { puppet: 'p2', home: 'agent:Builder', name: 'Builder' };

/** A stand-in for the page and a bridge that holds puppets' voices as the real one does. */
function world(stored: string | null = null) {
  const bridge = { voices: ['amy', 'alan', 'alba'], puppets: {} as Record<string, string>, samples: [] as Array<string | null>, sets: [] as Array<[string, string | null]> };
  const state = (): VoiceState => ({ available: true, voices: bridge.voices, usual: 'amy', puppets: { ...bridge.puppets } });
  const link = (): VoiceLink => {
    return {
      get state() {
        return state();
      },
      revision: 0,
      can: true,
      set(puppet, voice) {
        bridge.sets.push([puppet, voice]);
        if (voice === null) delete bridge.puppets[puppet];
        else bridge.puppets[puppet] = voice;
        return true;
      },
      sample(voice) {
        bridge.samples.push(voice);
        return Promise.resolve(Uint8Array.from([1, 2, 3]));
      },
    };
  };
  const it = {
    bridge,
    time: 0,
    saved: stored,
    voicesOn: true,
    bodies: [scout, builder],
    facing: null as string | null,
    played: [] as string[],
    tick: () => {},
    link: { state: 'connected', voices: link(), bridgeConfig: null } as ReturnType<VoicePickerPage['link']>,
    /** The bridge started anew: it has forgotten every voice. */
    restart() {
      bridge.puppets = {};
      it.link = { state: 'connected', voices: link(), bridgeConfig: null };
    },
  };
  const page: VoicePickerPage = {
    stage: { scene: {} as never, getListenerPose: () => ({ pos: {} as never, forward: {} as never }) },
    link: () => it.link,
    bodies: () => it.bodies,
    facing: () => it.facing,
    play: (puppet) => {
      it.played.push(puppet);
      return Promise.resolve(it.voicesOn ? 2 : null);
    },
    voicesOn: () => it.voicesOn,
    setVoices: (on) => (it.voicesOn = on),
    storage: { read: () => it.saved, write: (value) => (it.saved = value) },
    now: () => it.time,
    every: (run) => {
      it.tick = run;
      return () => {};
    },
    load: () => Promise.reject(new Error('no window in a test')),
  };
  return Object.assign(it, { page });
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('the player’s choice of an agent’s voice', () => {
  it('is for the agent the talk control is for, heard first and then kept', async () => {
    const w = world();
    w.facing = 'p2';
    const picker = createVoicePicker(w.page);
    expect(picker.model()).toMatchObject({ link: 'ready', target: 'p2', current: null, heard: undefined });
    picker.actions.hear('alan');
    await settle();
    // Heard from that agent's puppet, and nothing is chosen yet.
    expect(w.bridge.samples).toEqual(['alan']);
    expect(w.played).toEqual(['p2']);
    expect(w.bridge.sets).toEqual([]);
    expect(picker.model()).toMatchObject({ heard: 'alan', current: null, sample: 'Playing from Builder.' });
    picker.actions.keep();
    expect(w.bridge.puppets).toEqual({ p2: 'alan' });
    expect(picker.model().current).toBe('alan');
    expect(JSON.parse(w.saved!)).toEqual({ 'agent:Builder': 'alan' });
    // Another agent: its own choice.
    picker.actions.target('p1');
    expect(picker.model()).toMatchObject({ target: 'p1', current: null, heard: undefined });
    picker.dispose();
  });

  it('outlasts a reload of the page and a restart of the bridge', () => {
    const w = world(JSON.stringify({ 'convo:abc': 'alba' }));
    const picker = createVoicePicker(w.page);
    w.tick();
    expect(w.bridge.puppets).toEqual({ p1: 'alba' });
    w.tick();
    expect(w.bridge.sets).toHaveLength(1);
    w.restart();
    w.tick();
    expect(w.bridge.puppets).toEqual({ p1: 'alba' });
    // The puppet got another id, as after a reload: the choice goes by what the agent is known by.
    w.bodies = [{ ...scout, puppet: 'p7' }];
    w.tick();
    expect(w.bridge.puppets).toMatchObject({ p7: 'alba' });
    picker.dispose();
  });

  it('takes over what an agent chose for itself', () => {
    const w = world(JSON.stringify({ 'convo:abc': 'alba' }));
    const picker = createVoicePicker(w.page);
    w.tick();
    w.time += 10_000;
    // Its agent used `puppet_voice`.
    w.bridge.puppets.p1 = 'alan';
    w.tick();
    expect(picker.choices).toEqual({ 'convo:abc': 'alan' });
    picker.dispose();
  });

  it('plays no sample for a player who has voices muted, and does not turn them on', async () => {
    const w = world();
    w.voicesOn = false;
    const picker = createVoicePicker(w.page);
    picker.actions.hear('alan');
    await settle();
    expect(w.bridge.samples).toEqual([]);
    expect(w.voicesOn).toBe(false);
    expect(picker.model()).toMatchObject({ heard: 'alan', voicesOn: false });
    expect(picker.model().sample).toContain('muted');
    // It can still be kept; and the switch in the window is the player's own press.
    picker.actions.keep();
    expect(w.bridge.puppets).toEqual({ p1: 'alan' });
    picker.actions.setVoices(true);
    expect(w.voicesOn).toBe(true);
    picker.dispose();
  });

  it('asks for one sample at a time when voices are pressed quickly, and speaks of the last only', async () => {
    const w = world();
    const picker = createVoicePicker(w.page);
    picker.actions.hear('alan');
    picker.actions.hear('alba');
    await settle();
    expect(w.bridge.samples).toEqual(['alan']);
    // The first one's sound came after the second press: it is not played.
    expect(w.played).toEqual([]);
    expect(picker.model()).toMatchObject({ heard: 'alba', sample: 'Press it again to hear it.' });
    w.time += 1000;
    picker.actions.hear('alba');
    await settle();
    expect(w.played).toEqual(['p1']);
    picker.dispose();
  });

  it('says what kind of bridge it is when there is nothing to choose', () => {
    const w = world();
    const picker = createVoicePicker(w.page);
    w.link = { state: 'connecting', voices: NO_VOICE_LINK, bridgeConfig: null };
    expect(picker.model().link).toBe('off');
    w.link = { state: 'connected', voices: NO_VOICE_LINK, bridgeConfig: null };
    expect(picker.model().link).toBe('personas');
    const old = { ...NO_VOICE_LINK };
    w.link = { state: 'connected', voices: old, bridgeConfig: { facts: [], problem: '', settings: [{ key: 'voice', label: 'Agents’ usual voice', value: 'amy', options: [{ value: 'amy', name: 'amy' }, { value: 'alan', name: 'alan' }] }] } };
    expect(picker.model()).toMatchObject({ link: 'old', voices: ['amy', 'alan'] });
    w.link = { state: 'connected', voices: { ...old, can: true }, bridgeConfig: null };
    expect(picker.model().link).toBe('asking');
    w.link = { state: 'connected', voices: { ...old, can: true, state: { available: false, voices: [], puppets: {} } }, bridgeConfig: null };
    expect(picker.model().link).toBe('none');
    w.tick();
    expect(w.bridge.sets).toEqual([]);
    picker.dispose();
  });
});
