import { describe, expect, it } from 'vitest';
import { prefsChange } from './bridgeConfigView.ts';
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
});
