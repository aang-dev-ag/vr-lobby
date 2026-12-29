/**
 * The list of changes a build carries: vite.config.ts reads it from git when it builds, and the board in
 * the room shows it (board.ts). No browser code here, the build imports it.
 *
 * A commit can say more in its trailers: `Try: …` (what to try, in a player's words) and `Player: …`
 * (who it is from, where the commit's author is an agent).
 */
export interface Change {
  id: string;
  /** When it was committed, ISO 8601. */
  at: string;
  who: string;
  title: string;
  /** What to try; empty if the commit does not say. */
  tryIt: string;
}

/** How many changes a build carries. */
export const CHANGE_LIMIT = 30;

/** What reaches the page: docs and tests of other programs are not news to a player. */
export const CHANGE_PATHS: readonly string[] = ['web', 'tools/desktop-agent', ':(exclude)*.md'];

/** For `git log --format=`: fields end with NUL, commits with the record separator. */
export const LOG_FORMAT =
  '%h%x00%cI%x00%an%x00%s%x00%(trailers:key=Try,valueonly,separator=%x20)%x00%(trailers:key=Player,valueonly,separator=%x2C%x20)%x1e';

export function parseChanges(log: string): Change[] {
  return log.split('\x1e').flatMap((record) => {
    const [id = '', at = '', author = '', subject = '', tryIt = '', player = ''] = record.trim().split('\0');
    if (!id || !subject) return [];
    // "web: " says where the code is, which a player does not care about.
    const bare = subject.replace(/^(web|ci|bridge)(\([^)]*\))?:\s*/i, '').replace(/\s*\[skip ci\]/i, '');
    const title = bare.charAt(0).toUpperCase() + bare.slice(1);
    return [{ id, at, who: player.trim() || author, title, tryIt: tryIt.trim() }];
  });
}

/** The changes newer than the one with id `seen`, newest first; none if nothing was ever seen. */
export function unseenChanges(changes: readonly Change[], seen: string | null): readonly Change[] {
  if (!seen) return [];
  const at = changes.findIndex((c) => c.id === seen);
  // Not in the list any more: more has happened than the list holds.
  return at < 0 ? changes : changes.slice(0, at);
}
