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

  it('leaves out T3 Code’s MCP server, offered tools and what writes down speech', () => {
    expect(voices({ mcp_offers: ['kokoro'] })).toEqual(['off', 'wyoming:piper-tts']);
  });

  it('keeps an endpoint it cannot tell apart, and what was chosen before', () => {
    expect(voices({})).toEqual(['off', 'wyoming:piper-tts', 'openai-http:kokoro']);
    expect(voices({ tts: { protocol: 'openai-http', source: 't3' } })).toContain('openai-http:t3');
  });

  it('offers a program that runs once only when its name says it does speech', () => {
    const programs = ['ideas-read', 'ideas-pull', 'macos-say', 'mac/whisper'].map((id) => ({ id, kind: 'oneshot-file' }));
    const only = { ...manifest, endpoints: [], executables: programs } as unknown as Manifest;
    const { settings } = buildBridgeConfig({ manifest: only, primary: only, remotes: [], prefs: base, agents: [], agent: null, autoApprove: false, problem: '' });
    const offered = (key: string) => settings.find((s) => s.key === key)!.options.map((o) => o.value);
    expect(offered('tts')).toEqual(['off', 'oneshot-file:macos-say']);
    expect(offered('stt')).toEqual(['off', 'oneshot-file:mac/whisper']);
  });

  it('goes by what an entry says it is for, whatever its name', () => {
    const said = {
      ...manifest,
      endpoints: [
        { id: 'lantern', protocol: 'http', provides: ['tts'] },
        { id: 'piper-tts', protocol: 'http', provides: ['stt'] },
        { id: 'coach', protocol: 'http', provides: ['mcp'] },
      ],
      executables: [{ id: 'ideas-read', kind: 'oneshot-file', provides: [] }, { id: 'say', kind: 'oneshot-file', provides: ['stt'] }],
    } as unknown as Manifest;
    const { settings } = buildBridgeConfig({ manifest: said, primary: said, remotes: [], prefs: base, agents: [], agent: null, autoApprove: false, problem: '' });
    const offered = (key: string) => settings.find((s) => s.key === key)!.options.map((o) => o.value);
    expect(offered('tts')).toEqual(['off', 'openai-http:lantern']);
    expect(offered('stt')).toEqual(['off', 'openai-batch:piper-tts', 'oneshot-file:say']);
    expect(settings.filter((s) => s.key.startsWith('mcp.')).map((s) => s.key)).toEqual(['mcp.coach']);
  });
});
