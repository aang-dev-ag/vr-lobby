/** The models, textures and sounds of a world. */
import type * as THREE from 'three';
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import type { AssetCache } from './assets/assetCache.ts';
import { AssetVisuals } from './assets/assetVisuals.ts';
import { createWorldAssets, touchesAssets, type WorldAssets } from './assets/worldAssets.ts';
import { WorldSounds } from './assets/worldSounds.ts';
import type { WorldStore } from './types.ts';
import { peerEngines } from './worldStore.ts';

export interface WorldMedia {
  assets: WorldAssets;
  visuals: AssetVisuals;
  sounds: WorldSounds;
  dispose: () => void;
}

export interface WorldMediaOptions {
  store: WorldStore;
  positionOf: (id: string) => THREE.Vector3 | null;
  cache: AssetCache;
  peer: () => WebRTCPeer | null;
  graphics: GraphicsProfile;
  audio: () => AudioContext | null;
  /** The assets in the room, or how many are still on their way, changed. */
  changed: () => void;
}

/** Before the view is made: it asks for models as soon as there are entities. */
export function createWorldMedia({ store, positionOf, cache, peer, graphics, audio, changed }: WorldMediaOptions): WorldMedia {
  const assets = createWorldAssets({
    store,
    cache,
    send: (msg) => peer()?.sendWorld(msg),
    sendChunk: (bytes) => peer()?.sendAssetChunk(bytes) ?? false,
    bufferedAmount: () => peer()?.assetsBufferedAmount ?? 0,
    canAsk: () => peer()?.canSendAssets === true && peerEngines(store) !== null,
  });
  const visuals = new AssetVisuals({ assets, profile: graphics });
  const sounds = new WorldSounds({ store, assets, context: audio, positionOf, hrtf: graphics.id !== 'steam-frame' });
  assets.subscribe(changed);
  store.subscribe((change) => {
    if (change.kind === 'update' ? touchesAssets(change.patch) : change.kind !== 'owner' && change.kind !== 'event') changed();
  });
  return {
    assets,
    visuals,
    sounds,
    dispose: () => {
      sounds.dispose();
      visuals.dispose();
      assets.dispose();
    },
  };
}
