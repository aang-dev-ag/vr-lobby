import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_AVATAR_SETTINGS, avatarSettings, onAvatarSettings, parseAvatarSettings, reportNeuralFace, reportRealisticHead, setAvatarSettings } from '../../avatar/avatarSettings.ts';
import type { Setting } from '../registry.ts';
import { avatarSettingsSection } from './avatar.ts';

const find = (key: string): Setting | undefined => avatarSettingsSection().find((s) => s.key === `avatar.${key}`);

afterEach(() => {
  setAvatarSettings({ ...DEFAULT_AVATAR_SETTINGS });
  reportNeuralFace('');
  reportRealisticHead('');
});

describe('the settings of the faces', () => {
  it('start with the simple head and without the neural face', () => {
    expect(avatarSettings()).toEqual({ head: 'bust', neuralFace: false });
    expect(avatarSettingsSection().map((s) => [s.key, s.section, s.group])).toEqual([
      ['avatar.head', 'room', 'Faces'],
      ['avatar.neural_face', 'room', 'Faces'],
      ['avatar.forget_model', 'room', 'Faces'],
    ]);
  });

  it('take what was kept only as far as it is valid', () => {
    expect(parseAvatarSettings('')).toEqual(DEFAULT_AVATAR_SETTINGS);
    expect(parseAvatarSettings('{"head":"realistic","neuralFace":true}')).toEqual({ head: 'realistic', neuralFace: true });
    expect(parseAvatarSettings('{"head":"vrm","neuralFace":"yes"}')).toEqual(DEFAULT_AVATAR_SETTINGS);
    expect(parseAvatarSettings('[1]')).toEqual(DEFAULT_AVATAR_SETTINGS);
  });

  it('choose the head', () => {
    const head = find('head')!;
    if (head.kind !== 'choice') throw new Error('expected a choice');
    expect(head.get()).toBe('bust');
    head.set('realistic');
    expect(avatarSettings().head).toBe('realistic');
    reportRealisticHead('Loading…');
    expect(find('head')!.help).toBe('How your friend looks to you. Loading…');
    head.set('something else');
    expect(avatarSettings().head).toBe('bust');
  });

  it('ask before the download of the neural face, and show what it is doing while it is on', () => {
    const neural = find('neural_face')!;
    if (neural.kind !== 'toggle') throw new Error('expected a switch');
    expect(neural.confirm?.('on')).toContain('404 MB');
    expect(neural.confirm?.('off')).toBeNull();
    expect(find('neural_face_state')).toBeUndefined();
    neural.set(true);
    expect(avatarSettings().neuralFace).toBe(true);
    const state = find('neural_face_state')!;
    if (state.kind !== 'info') throw new Error('expected a line of text');
    expect(state.get()).toBe('Starting…');
    reportNeuralFace('Downloading the model: 42%');
    expect(state.get()).toBe('Downloading the model: 42%');
  });

  it('tell everyone who listens, once per change', () => {
    const seen: string[] = [];
    const stop = onAvatarSettings((settings) => seen.push(settings.head));
    setAvatarSettings({ head: 'realistic' });
    setAvatarSettings({ head: 'realistic' });
    stop();
    setAvatarSettings({ head: 'bust' });
    expect(seen).toEqual(['realistic']);
  });
});
