/**
 * Models and textures on the GPU, one of each however many entities show it, and gone as soon as
 * none does. The view asks for them by hash; the answer may take a download, or never come.
 */
import * as THREE from 'three';
import { worldTexturePxFor } from '../../scene/displaySettings.ts';
import type { GraphicsProfile } from '../../scene/graphicsProfile.ts';
import { WORLD_ASSET_TYPES, type WorldAssetKind } from '../types.ts';
import type { AssetMeta } from './assetCache.ts';
import type { ModelInstance, ModelTemplate } from './modelLoader.ts';
import { hasAlpha } from './sniff.ts';
import type { WorldAssets } from './worldAssets.ts';

export type { ModelInstance } from './modelLoader.ts';

type Assets = Pick<WorldAssets, 'meta' | 'read' | 'subscribe' | 'reportBroken'>;

export type AssetProfile = Pick<GraphicsProfile, 'id'> &
  Partial<Pick<GraphicsProfile, 'maxAnisotropy' | 'worldDetail'>>;

export interface AssetVisualsOptions {
  assets: Assets;
  /** Smaller textures and no refraction when the headset draws the room itself. Default: full. */
  profile?: AssetProfile;
}

interface Entry<T> {
  /** Those waiting for it or showing it. */
  users: Set<(value: T) => void>;
  value: T | null;
  loading: boolean;
}

/** What is loaded from assets of one kind, counted by its users. */
class Shared<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly unsubscribe: () => void;
  /** One at a time: decoding is work, and several at once would show as a stutter. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly kind: WorldAssetKind,
    private readonly assets: Assets,
    private readonly load: (bytes: Uint8Array, meta: AssetMeta) => Promise<T>,
    private readonly free: (value: T) => void,
  ) {
    this.unsubscribe = assets.subscribe((hash) => {
      const entry = this.entries.get(hash);
      if (entry) this.start(hash, entry);
    });
  }

  /** Calls `ready` once it can be shown, at once if it is loaded. Returns how to give it back. */
  take(hash: string, ready: (value: T) => void): () => void {
    let entry = this.entries.get(hash);
    if (!entry) {
      entry = { users: new Set(), value: null, loading: false };
      this.entries.set(hash, entry);
    }
    // A function of its own, in case the same one is given twice.
    const user = (value: T): void => ready(value);
    entry.users.add(user);
    if (entry.value !== null) user(entry.value);
    else this.start(hash, entry);
    return () => {
      if (!entry.users.delete(user) || entry.users.size > 0) return;
      if (this.entries.get(hash) === entry) this.entries.delete(hash);
      if (entry.value !== null) this.free(entry.value);
      entry.value = null;
    };
  }

  private start(hash: string, entry: Entry<T>): void {
    const meta = this.assets.meta(hash);
    if (!meta || entry.loading || entry.value !== null) return;
    if (WORLD_ASSET_TYPES[meta.mime] !== this.kind) return; // the friend's side mixed them up
    entry.loading = true;
    this.queue = this.queue.then(async () => {
      try {
        const bytes = entry.users.size ? await this.assets.read(hash) : null;
        if (!bytes || !entry.users.size) return;
        const value = await this.load(bytes, meta);
        if (!entry.users.size) return this.free(value);
        entry.value = value;
        this.assets.reportBroken(hash, null);
        for (const user of [...entry.users]) user(value);
      } catch (err) {
        this.assets.reportBroken(hash, err instanceof Error ? err.message : String(err));
      } finally {
        entry.loading = false;
      }
    });
  }

  /** Hashes on the GPU now. */
  get shown(): string[] {
    return Array.from(this.entries).flatMap(([hash, { value }]) => (value === null ? [] : [hash]));
  }

  forEachLoaded(fn: (value: T) => void): void {
    for (const entry of this.entries.values()) {
      if (entry.value !== null) fn(entry.value);
    }
  }

  dispose(): void {
    this.unsubscribe();
    for (const entry of this.entries.values()) {
      entry.users.clear();
      if (entry.value !== null) this.free(entry.value);
      entry.value = null;
    }
    this.entries.clear();
  }
}

export class AssetVisuals {
  private readonly textures: Shared<THREE.Texture>;
  private readonly models: Shared<ModelTemplate>;
  private simple: boolean;
  private maxTexturePx: number;
  private maxAnisotropy: number;

  constructor({ assets, profile }: AssetVisualsOptions) {
    this.simple = profile?.id === 'steam-frame';
    this.maxTexturePx = worldTexturePxFor(profile?.worldDetail ?? (this.simple ? 'low' : 'normal'));
    this.maxAnisotropy = Math.min(16, Math.max(1, profile?.maxAnisotropy ?? (this.simple ? 4 : 8)));
    this.textures = new Shared(
      'image',
      assets,
      (bytes, meta) => loadTexture(bytes, meta, this.maxTexturePx, this.maxAnisotropy),
      freeTexture,
    );
    this.models = new Shared(
      'model',
      assets,
      async (bytes) =>
        (await import('./modelLoader.ts')).loadModel(bytes, {
          maxTexturePx: this.maxTexturePx,
          simple: this.simple,
          maxAnisotropy: this.maxAnisotropy,
        }),
      (template) => template.dispose(),
    );
  }

  setProfile(profile?: AssetProfile): void {
    this.simple = profile?.id === 'steam-frame';
    this.maxTexturePx = worldTexturePxFor(profile?.worldDetail ?? (this.simple ? 'low' : 'normal'));
    const nextAniso = Math.min(16, Math.max(1, profile?.maxAnisotropy ?? (this.simple ? 4 : 8)));
    const anisoChanged = nextAniso !== this.maxAnisotropy;
    this.maxAnisotropy = nextAniso;
    if (!anisoChanged) return;
    this.textures.forEachLoaded((texture) => {
      if (texture.anisotropy !== nextAniso) {
        texture.anisotropy = nextAniso;
        texture.needsUpdate = true;
      }
    });
    this.models.forEachLoaded((template) => template.setAnisotropy(nextAniso));
  }

  /** `userData.cutout` on the texture: it has parts to see through. */
  texture(hash: string, ready: (texture: THREE.Texture) => void): () => void {
    return this.textures.take(hash, ready);
  }

  /** `ready` gets an instance of its own, which the returned function takes back. */
  model(hash: string, ready: (instance: ModelInstance) => void): () => void {
    let instance: ModelInstance | null = null;
    const release = this.models.take(hash, (template) => {
      instance = template.instantiate();
      ready(instance);
    });
    return () => {
      instance?.dispose();
      instance = null;
      release();
    };
  }

  get shown(): { models: string[]; textures: string[] } {
    return { models: this.models.shown, textures: this.textures.shown };
  }

  dispose(): void {
    this.textures.dispose();
    this.models.dispose();
  }
}

async function loadTexture(
  bytes: Uint8Array,
  meta: AssetMeta,
  maxPx: number,
  anisotropy: number,
): Promise<THREE.Texture> {
  const { width = 1, height = 1 } = meta.details.image ?? {};
  const factor = Math.min(1, maxPx / Math.max(width, height));
  const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: meta.mime }), {
    // WebGL does not turn bitmaps over by itself, as it does with other pictures.
    imageOrientation: 'flipY',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
    ...(factor < 1
      ? {
          resizeWidth: Math.max(1, Math.round(width * factor)),
          resizeHeight: Math.max(1, Math.round(height * factor)),
          resizeQuality: 'high' as const,
        }
      : {}),
  });
  const texture = new THREE.Texture(bitmap);
  texture.flipY = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = anisotropy;
  texture.userData.cutout = hasAlpha(bytes, meta.mime);
  texture.needsUpdate = true;
  return texture;
}

function freeTexture(texture: THREE.Texture): void {
  texture.dispose();
  (texture.image as ImageBitmap).close();
}
