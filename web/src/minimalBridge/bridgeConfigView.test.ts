import { describe, expect, it } from 'vitest';
import { buildBridgeConfig, prefsChange } from './bridgeConfigView.ts';
import type { MinimalBridgePrefs } from './contracts.ts';
import type { Manifest } from './wire.ts';

describe('the Screen sound setting', () => {
  it('says whether it is asked for, and whether it is played here too', () => {
    const before: MinimalBridgePrefs = { version: 1, video: {}, auto_approve: false, lend: false, remotes: [] };
    const after = (value: string) => prefsChange('video.sound', value, {} as Manifest)!(before);
    expect(after('on')).toMatchObject({ screen_sound: true, screen_sound_here: false });
    expect(after('here')).toMatchObject({ screen_sound: true, screen_sound_here: true });
    expect(after('off')).toMatchObject({ screen_sound: false, screen_sound_here: false });
    expect(after('room')).toMatchObject({ screen_sound: true, screen_sound_here: false, screen_sound_room: true });
    expect(after('on')).toMatchObject({ screen_sound_room: false });
  });

  it('offers "from the screen" only on trial, and shows one stored as plain "On" otherwise', () => {
    const manifest = { endpoints: [], executables: [], video: [{ id: 'pc', control: true }], features: {} } as unknown as Manifest;
    const prefs: MinimalBridgePrefs = { version: 1, video: {}, auto_approve: false, lend: false, remotes: [], screen_sound: true, screen_sound_room: true };
    const sound = (roomSound?: boolean) => {
      const { settings } = buildBridgeConfig({ manifest, primary: manifest, remotes: [], prefs, agents: [], agent: null, autoApprove: false, problem: '', ...(roomSound === undefined ? {} : { roomSound }) });
      const found = settings.find((s) => s.key === 'video.sound')!;
      return { value: found.value, options: found.options.map((o) => o.value) };
    };
    expect(sound()).toEqual({ value: 'on', options: ['on', 'here', 'off'] });
    expect(sound(true)).toEqual({ value: 'room', options: ['on', 'room', 'here', 'off'] });
  });
});

describe('the voices offered', () => {
  const manifest = {
    endpoints: [{ id: 'piper-tts', protocol: 'tcp' }, { id: 't3', protocol: 'http' }, { id: 'kokoro', protocol: 'http' }],
    executables: [{ id: 'whisper', kind: 'oneshot-file' }],
    video: [],
    features: {},
  } as unknown as Manifest;
  const base: MinimalBridgePrefs = { version: 1, video: {}, auto_approve: false, lend: false, remotes: [] };
  const voices = (more: Partial<MinimalBridgePrefs>) => {
    const prefs = { ...base, ...more };
    const { settings } = buildBridgeConfig({ manifest, primary: manifest, remotes: [], prefs, agents: [], agent: null, autoApprove: false, problem: '' });
    return settings.find((s) => s.key === 'tts')!.options.map((o) => o.value);
  };

  it('leaves out T3 Code’s MCP server, offered tools and the program that writes down speech', () => {
    expect(voices({ stt: { protocol: 'oneshot-file', source: 'whisper' }, mcp_offers: ['kokoro'] })).toEqual(['off', 'wyoming:piper-tts']);
  });

  it('keeps what it cannot tell apart, and what was chosen before', () => {
    expect(voices({})).toEqual(['off', 'wyoming:piper-tts', 'openai-http:kokoro', 'oneshot-file:whisper']);
    expect(voices({ tts: { protocol: 'openai-http', source: 't3' } })).toContain('openai-http:t3');
  });
});
