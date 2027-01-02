/**
 * The pages of the wrist menu as its shell (../wristMenu.ts) turns them. They are a chunk of their own, asked for as
 * the menu is made: nobody sees it before they are in VR, and the page's first download is smaller by them.
 */
import type { navigateClipboard } from './clipboardPage.ts';
import type { layoutMenu, roomPage } from './pages.ts';
import type { navigateRoster } from './rosterPage.ts';

export interface Book {
  layoutMenu: typeof layoutMenu;
  roomPage: typeof roomPage;
  navigateRoster: typeof navigateRoster;
  navigateClipboard: typeof navigateClipboard;
}

let book: Book | null = null;
let coming: Promise<void> | null = null;

/** Null until it has come: the menu is then empty. */
export const openBook = (): Book | null => book;

export function fetchBook(): Promise<void> {
  coming ??= Promise.all([import('./pages.ts'), import('./rosterPage.ts'), import('./clipboardPage.ts')]).then(
    ([pages, roster, clipboard]) => {
      book = { layoutMenu: pages.layoutMenu, roomPage: pages.roomPage, navigateRoster: roster.navigateRoster, navigateClipboard: clipboard.navigateClipboard };
    },
    (err: unknown) => {
      console.warn('[vr-lobby] the wrist menu is not available:', err);
      // Asked for again with the next menu that is made.
      coming = null;
    },
  );
  return coming;
}
