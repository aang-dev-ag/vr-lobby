/**
 * The friend's screens that are heard: each has a gizmo for its mute and volume. Where they stand is the
 * friend's to say, so they cannot be moved.
 */
import type { Movable } from '../ui/movable.ts';
import { soundLevels } from '../audio/soundLevels.ts';
import type { VirtualScreen } from './virtualScreen.ts';

/** What the key of each begins with. Not screenSounds.ts's `screenSoundKey`: that module is fetched only when there is sound. */
export const FRIEND_SCREEN = 'friend-screen:';

export function friendScreenGizmos(screenOf: (id: string) => VirtualScreen | null): (ids: readonly string[]) => Movable[] {
  const made = new Map<string, Movable>();
  const gizmo = (id: string): Movable => {
    const key = `${FRIEND_SCREEN}${id}`;
    return {
      key,
      title: 'Friend’s screen',
      sharing: 'seen',
      fixed: true,
      intersect(origin, direction) {
        const hit = screenOf(id)?.intersectRay(origin, direction, true);
        return hit?.part === 'body' ? hit.distance : null;
      },
      top(out) {
        const now = screenOf(id);
        return now ? out.set(0, now.heightM / 2, 0).applyQuaternion(now.group.quaternion).add(now.group.position) : out;
      },
      base: (out) => out.copy(screenOf(id)?.group.position ?? out),
      yaw: () => screenOf(id)?.group.rotation.y ?? 0,
      grab: () => false,
      moveTo: () => {},
      options: () => soundLevels.options(key),
    };
  };
  return (ids) =>
    ids.flatMap((id) => {
      if (!screenOf(id)) return [];
      let movable = made.get(id);
      if (!movable) made.set(id, (movable = gizmo(id)));
      return [movable];
    });
}
