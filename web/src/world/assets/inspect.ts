import {
  WORLD_ASSET_TYPES,
  WORLD_MAX_ASSET_BYTES,
  WORLD_MAX_IMAGE_PIXELS,
  WORLD_MAX_SOUND_S,
  WorldError,
  type WorldAssetKind,
  type WorldAssetMime,
} from '../types.ts';
import { inspectGlb, type GlbInfo } from './glb.ts';
import { describeUnknown, imageSize, sniffMime, soundSeconds, type ImageSize } from './sniff.ts';

/** What an agent wants to know of an asset before it uses it. */
export interface AssetDetails {
  model?: GlbInfo;
  image?: ImageSize;
  sound?: { seconds: number };
}

export interface InspectedAsset {
  mime: WorldAssetMime;
  kind: WorldAssetKind;
  details: AssetDetails;
}

/**
 * Decides whether these bytes may be an asset, whoever they come from: this player's agent or the
 * friend's page. Throws a `WorldError` that says what to change.
 */
export function inspectAsset(bytes: Uint8Array): InspectedAsset {
  if (bytes.length === 0) throw new WorldError('invalid', 'the asset is empty');
  if (bytes.length > WORLD_MAX_ASSET_BYTES) {
    throw new WorldError('limit', `the asset is ${bytes.length} bytes; at most ${WORLD_MAX_ASSET_BYTES} (4 MiB) are allowed`);
  }
  const mime = sniffMime(bytes);
  if (!mime) {
    throw new WorldError(
      'invalid',
      `the asset is ${describeUnknown(bytes)}; use a model as .glb, a picture as PNG, JPEG or WebP, or a sound as MP3, OGG or WAV`,
    );
  }
  const kind = WORLD_ASSET_TYPES[mime];
  if (kind === 'model') return { mime, kind, details: { model: inspectGlb(bytes) } };
  if (kind === 'image') {
    const size = imageSize(bytes, mime);
    if (!size) throw new WorldError('invalid', 'the picture is broken: its size cannot be read');
    if (size.width * size.height > WORLD_MAX_IMAGE_PIXELS) {
      throw new WorldError('limit', `the picture is ${size.width} x ${size.height}; at most 8192 x 8192 pixels are allowed`);
    }
    return { mime, kind, details: { image: size } };
  }
  const seconds = soundSeconds(bytes, mime);
  if (seconds === null) throw new WorldError('invalid', 'the sound is broken or uses a codec that is not supported (OGG has to be Opus or Vorbis)');
  if (seconds > WORLD_MAX_SOUND_S) {
    throw new WorldError('limit', `the sound is ${Math.round(seconds)} s long; at most ${WORLD_MAX_SOUND_S} s are allowed`);
  }
  return { mime, kind, details: { sound: { seconds: Math.round(seconds * 100) / 100 } } };
}
