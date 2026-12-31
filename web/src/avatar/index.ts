import { HeadAudioFaceDriver } from './headAudioDriver.ts';
import { MinimalVoxelBustRenderer } from './minimalBustRenderer.ts';
import { SwitchingAvatarRenderer } from './switchingAvatarRenderer.ts';
import { SwitchingFaceDriver } from './switchingFaceDriver.ts';
import { createAvatarRegistry } from './types.ts';

export const avatarRegistry = createAvatarRegistry();
// The first of each is what the page gets. Both begin as v1 and change only when the player
// chooses the neural face or the realistic head (avatarSettings.ts).
avatarRegistry.registerFaceDriver('switching-v2', () => new SwitchingFaceDriver());
avatarRegistry.registerFaceDriver('headaudio-v1', () => new HeadAudioFaceDriver());
avatarRegistry.registerRenderer('switching-v2', (opts) => new SwitchingAvatarRenderer(opts));
avatarRegistry.registerRenderer('minimal-voxel-bust-v1', (opts) => new MinimalVoxelBustRenderer(opts));

export * from './types.ts';
export * from './avatarSettings.ts';
export * from './headAudioDriver.ts';
export * from './minimalBustRenderer.ts';
export * from './jitterBuffer.ts';
export * from './remoteFaceFallback.ts';
export * from './spatialTemplate.ts';
