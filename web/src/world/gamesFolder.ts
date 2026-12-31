/**
 * The page's door to the games folder: games and behaviors that are files on this player's computer, read
 * through the bridge (docs/AGENT-WORLD-GUIDE.md, "The games folder"). What reads and keeps them is loaded
 * when a bridge that reads files connects, or when somebody first asks: it is not in the main bundle.
 */
import type { GamesFolder } from './gamesFolderTypes.ts';

export function createGamesFolder(changed: () => void): GamesFolder {
  let folder: GamesFolder | null = null;
  const load = async (): Promise<GamesFolder> =>
    (folder = (await import('../minimalBridge/games/folderReader.ts')).createFolderReader({ changed }));
  let loading: ReturnType<typeof load> | undefined;
  const reader = () =>
    (loading ??= load().catch((error: unknown) => {
      // Tried again with the next question.
      loading = undefined;
      throw error;
    }));
  return {
    get games() {
      return folder?.games ?? [];
    },
    get problems() {
      return folder?.problems ?? [];
    },
    refresh: () => reader().then((f) => f.refresh(), console.warn),
    open: (name) => reader().then((f) => f.open(name)),
    behaviors: () => reader().then((f) => f.behaviors(), () => []),
    behavior: (name) => reader().then((f) => f.behavior(name)),
    attach(files) {
      // One that was never loaded has no bridge to lose.
      if (files || loading) reader().then((f) => f.attach(files), console.warn);
    },
  };
}
