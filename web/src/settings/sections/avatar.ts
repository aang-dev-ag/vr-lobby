/**
 * Faces: how the friend's head is drawn for this player, and whether this player's own face is moved
 * by the neural model (avatar/avatarSettings.ts). Both are off until chosen: the realistic head is a
 * download of 1.5 MB, the neural face one of 404 MB that needs a fast graphics card.
 */
import { avatarSettings, neuralFaceStatus, onAvatarSettings, parseAvatarSettings, realisticHeadStatus, reportNeuralFace, setAvatarSettings } from '../../avatar/avatarSettings.ts';
import { readStored, writeStored } from '../../storedSettings.ts';
import type { Setting } from '../registry.ts';

export const AVATAR_SETTINGS_KEY = 'vr-lobby.avatar';

let restored = false;

/** Takes the player's choices from the browser, once, and keeps them there from then on. */
export function restoreAvatarSettings(): void {
  if (restored) return;
  restored = true;
  setAvatarSettings(parseAvatarSettings(readStored(AVATAR_SETTINGS_KEY)));
  onAvatarSettings((settings) => writeStored(AVATAR_SETTINGS_KEY, JSON.stringify(settings)));
}

const HEADS = [
  { value: 'bust', name: 'Simple' },
  { value: 'realistic', name: 'Realistic' },
] as const;

export function avatarSettingsSection(): Setting[] {
  const at = (key: string, label: string, keywords: string, help: string) => ({ key: `avatar.${key}`, section: 'room' as const, group: 'Faces', label, keywords, help });
  const settings = avatarSettings();
  return [
    {
      ...at('head', 'Your friend’s head', 'avatar face realistic human person bust blocky simple look appearance', realisticHeadStatus() && settings.head === 'realistic' ? `How your friend looks to you. ${realisticHeadStatus()}` : 'How your friend looks to you'),
      kind: 'choice',
      options: () => HEADS,
      get: () => avatarSettings().head,
      set: (value) => setAvatarSettings({ head: value === 'realistic' ? 'realistic' : 'bust' }),
    },
    {
      ...at('neural_face', 'Lifelike face from your voice', 'avatar lips mouth lipsync lip sync cheeks brows expression neural model AI realistic download graphics card', 'Moves your whole face as you speak, for your friend to see. Downloads 404 MB once and needs a fast graphics card'),
      kind: 'toggle',
      get: () => avatarSettings().neuralFace,
      set: (on) => setAvatarSettings({ neuralFace: on }),
      confirm: (to) => (to === 'on' ? 'It downloads 404 MB and uses your graphics card while you speak' : null),
    },
    // What it is doing, while it is on: the download takes a while, and it may not suit this computer.
    ...(settings.neuralFace ? [{ ...at('neural_face_state', 'Lifelike face: what it is doing', 'status progress downloading running slow failed', 'Where it is not fast enough, the simple face carries on'), kind: 'info' as const, get: () => neuralFaceStatus() || 'Starting…' }] : []),
    {
      ...at('forget_model', 'Remove the downloaded face model', 'delete clear storage space disk free model', 'Frees the 404 MB it takes in this browser, and turns the lifelike face off'),
      kind: 'action',
      button: () => 'Remove',
      run: () => {
        setAvatarSettings({ neuralFace: false });
        void import('../../avatar/neural/modelCache.ts')
          .then((cache) => cache.forgetModels())
          .then((removed) => reportNeuralFace(removed > 0 ? 'The model was removed' : ''));
      },
    },
  ];
}
