import { HeadAudioFaceDriver } from './headAudioDriver.ts';
import { MinimalVoxelBustRenderer } from './minimalBustRenderer.ts';
import { createAvatarRegistry } from './types.ts';

export const avatarRegistry = createAvatarRegistry();
avatarRegistry.registerFaceDriver('headaudio-v1', () => new HeadAudioFaceDriver());
avatarRegistry.registerRenderer('minimal-voxel-bust-v1', (opts) => new MinimalVoxelBustRenderer(opts));

export * from './types.ts';
export * from './headAudioDriver.ts';
export * from './minimalBustRenderer.ts';
export * from './jitterBuffer.ts';
export * from './spatialTemplate.ts';
