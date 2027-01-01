import { WORLD_MAX_ASSET_BYTES, WorldError, type WorldStore } from '../types.ts';
import { createPhotoOps } from '../../photos/ops.ts';
import type { WorldAssets } from './worldAssets.ts';

/** Standard base64 to bytes. */
function decodeBase64(text: string): Uint8Array {
  // Checked before decoding: 4 characters for every 3 bytes.
  if (text.length > Math.ceil(WORLD_MAX_ASSET_BYTES / 3) * 4) {
    throw new WorldError('limit', `the asset is over ${WORLD_MAX_ASSET_BYTES} bytes (4 MiB), the most that is allowed`);
  }
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new WorldError('invalid', 'data_b64 is not base64 (plain base64, without line breaks or a "data:" prefix)');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The agent's ops on assets and sounds, for `AgentLinkOptions.asyncOps`. */
export function createAssetOps(
  store: WorldStore,
  assets: WorldAssets,
): Record<'asset_put' | 'asset_list' | 'play_sound' | 'photo_frame' | 'photo_deliver', (args: Record<string, unknown>) => Promise<unknown>> {
  return {
    ...createPhotoOps(store, assets, decodeBase64),
    async asset_put({ mime, data_b64 }) {
      if (typeof data_b64 !== 'string' || data_b64 === '') throw new WorldError('invalid', 'data_b64 must be the file as base64');
      if (mime !== undefined && typeof mime !== 'string') throw new WorldError('invalid', 'mime must be text such as "image/png"');
      return assets.put(decodeBase64(data_b64), mime);
    },
    asset_list: async () => assets.list(),
    async play_sound({ id, stop }) {
      const entity = store.get(String(id));
      if (!entity) throw new WorldError('not_found', `there is no entity "${String(id)}"; world_get lists them`);
      if (!entity.sound) throw new WorldError('invalid', `entity "${entity.id}" has no sound; give it one with world_update`);
      store.emit({ name: stop === true ? 'stop' : 'play', id: entity.id }, true);
      return {};
    },
  };
}
