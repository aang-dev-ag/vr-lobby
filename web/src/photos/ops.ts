/**
 * The page's part of what agents do with photos: hang one in the room, and hand one to the players. Who of the
 * agents on this page gets one is the lobby's to say (minimalBridge/photoShare.ts).
 */
import { buildThings } from '../world/prototypes/build.ts';
import { PHOTO_TAG, photo as frame } from '../world/prototypes/builders.ts';
import { WorldError, type WorldStore } from '../world/types.ts';
import type { WorldAssets } from '../world/assets/worldAssets.ts';
import { friendPhotos, givePlayer, type Photo } from './channel.ts';

/** `my_player`: the one the sender belongs to. Anything else is a persona of the friend's, by its name. */
export interface DeliverArgs extends Photo {
  to: string[];
}

export interface Delivered {
  delivered: string[];
  failed: Array<{ to: string; why: string }>;
}

/** Where a frame is hung when no place is named: two columns at each side of the screens, rows upwards. */
function place(count: number): { at: [number, number, number]; yaw: number } {
  const x = [-1.3, 1.3, -1.85, 1.85][count % 4]!;
  const z = 0.6;
  const y = 0.9 + 0.45 * (Math.floor(count / 4) % 3);
  return { at: [x, y, z], yaw: Math.round((Math.atan2(-x, 1.9 - z) * 180) / Math.PI) };
}

const isPoint = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

export function createPhotoOps(store: WorldStore, assets: WorldAssets, decode: (data: string) => Uint8Array) {
  const toFriend = async (photo: Photo, to: string, result: Delivered): Promise<void> => {
    const friend = friendPhotos();
    const why = friend ? friend.unavailable() : 'the other player is not here';
    const persona = to === 'friend' ? undefined : friend?.personas().find((p) => p.name.toLowerCase() === to.toLowerCase());
    if (to !== 'friend' && !persona) {
      const names = friend?.personas().map((p) => p.name) ?? [];
      result.failed.push({ to, why: `no persona of that name is in the room${names.length ? `; the other player's are ${names.join(', ')}` : ''}` });
    } else if (why) result.failed.push({ to, why });
    else {
      try {
        await friend!.send(photo, persona?.id);
        result.delivered.push(to);
      } catch (error) {
        result.failed.push({ to, why: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  return {
    async photo_frame(args: Record<string, unknown>) {
      const { data_b64, mime, at, width, caption, yaw } = args;
      const asset = await assets.put(decode(String(data_b64)), String(mime));
      if (asset.kind !== 'image' || !asset.image) throw new WorldError('invalid', 'that is not a picture a frame can show');
      const hung = [...store.entities()].filter((e) => e.tags?.includes(PHOTO_TAG)).length / 2;
      const spot = place(Math.floor(hung));
      const where = isPoint(at) ? at : spot.at;
      const turned = typeof yaw === 'number' ? yaw : isPoint(at) ? 0 : spot.yaw;
      const specs = frame(where, asset.hash, asset.image.width / asset.image.height, typeof width === 'number' ? width : undefined, typeof caption === 'string' ? caption : undefined, undefined, turned);
      // The same picture framed again moves its frame.
      const [built] = buildThings(store, [{ name: `photo-${asset.hash.slice(0, 8)}`, specs }]);
      return { ids: built!.ids, at: where };
    },
    async photo_deliver(args: Record<string, unknown>): Promise<Delivered> {
      const { to, ...photo } = args as unknown as DeliverArgs;
      const result: Delivered = { delivered: [], failed: [] };
      for (const target of to) {
        if (target !== 'my_player') await toFriend(photo, target, result);
        else if (givePlayer(photo)) result.delivered.push(target);
        else result.failed.push({ to: target, why: 'their page cannot take photos now' });
      }
      return result;
    },
  };
}
