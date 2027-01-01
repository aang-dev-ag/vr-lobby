/**
 * The players leave a room (rooms/roomsCore.ts): what its games are is kept, and they stop. Beside keptRules.ts
 * and not in it, so that it comes with the part of rooms that is fetched and not with the page's first file.
 */
import { keepRules } from './keptRules.ts';
import type { RulesHost } from './types.ts';

/**
 * The players leave `room`: its sets are kept as they run now, then stopped, which closes their windows and
 * ends the friend's copies of shared scripts, and the host is done with. What is kept is as it was before the
 * stopping, so that coming back finds the games on.
 */
export function leaveRules(storage: Pick<Storage, 'setItem'>, host: Pick<RulesHost, 'snapshot' | 'disposed' | 'list' | 'stop' | 'dispose'>, room: string, nowMs = Date.now()): void {
  if (host.disposed) return;
  const running = host.snapshot();
  for (const { name } of host.list()) {
    try {
      host.stop(name);
    } catch (err) {
      console.warn(`[rules] "${name}" could not be stopped for the way to another room:`, err);
    }
  }
  host.dispose();
  keepRules(storage, { snapshot: () => running, disposed: false }, nowMs, room);
}
