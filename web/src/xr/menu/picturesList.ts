/**
 * The pictures of the Clipboard page: every one the player took for their agent. Attach puts one with
 * what they say or type next; several can be attached.
 */
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, MENU_W, PAD, button, cell, clampPage, note, pageCount, pager } from './cells.ts';
import { clipPreview } from './clipPreview.ts';
import type { MenuState, MenuTarget, PictureEntry } from './types.ts';
import type { Widget } from './widgets.ts';

/** Where among the pictures the menu is. */
export interface PicturesUi {
  picturePage: number;
  /** The id of the picture shown large, or null for the grid. */
  pictureView: string | null;
}

export const PICTURES_PER_PAGE = 4;

const TILE_H = 212;
const UNDER_H = 64;
const ROW_STRIDE = TILE_H + UNDER_H + 20;
const DELETE_W = 220;

export const unseenPictures = ({ pictures }: MenuState): number => pictures.filter((p) => p.unseen).length;

export function picturesHint({ pictures }: MenuState): string {
  const unseen = pictures.filter((p) => p.unseen).length;
  if (unseen > 0) return unseen === 1 ? 'a new photo for you' : `${unseen} new photos for you`;
  const attached = pictures.filter((p) => p.attached).length;
  if (attached > 0) return `${attached} with what you say next`;
  return pictures.length ? `${pictures.length} kept` : 'what you showed';
}

const attachLabel = (p: PictureEntry): string => (p.attached ? 'Attached ✓' : 'Attach');

/** One picture shown large, in place of the page; null when none is open. */
export function picturesView({ pictures }: MenuState, ui: PicturesUi): Widget[] | null {
  const shot = ui.pictureView === null ? undefined : pictures.find((p) => p.id === ui.pictureView);
  if (!shot) return null;
  const actionY = BODY_BOTTOM - 96;
  const top = BODY_Y + 84;
  const bottom = actionY - GAP - (shot.note ? 44 : 0);
  return [
    button({ x: PAD, y: BODY_Y, w: 220, h: 72 }, 'picture_back', '‹ Back', { center: true }),
    { kind: 'text', style: 'label', text: shot.from ? `From ${shot.from}, ${shot.at}` : `Taken ${shot.at}`, rect: { x: PAD + 240, y: BODY_Y + 20, w: INNER_W - 240, h: 32 } },
    { kind: 'shot', rect: { x: PAD, y: top, w: INNER_W, h: bottom - top }, label: shot.at, shot, whole: true },
    ...(shot.note ? [note(bottom + 8, clipPreview(shot.note, 60))] : []),
    button({ x: PAD, y: actionY, w: INNER_W - DELETE_W - GAP, h: 92 }, `picture_attach:${shot.id}`, shot.attached ? 'Remove from message' : 'Attach to message', {
      tone: shot.attached ? 'on' : 'main',
      status: shot.attached ? 'Goes with what you say next' : 'Then talk or type to a persona',
      center: true,
    }),
    button({ x: MENU_W - PAD - DELETE_W, y: actionY, w: DELETE_W, h: 92 }, `picture_delete:${shot.id}`, 'Delete', { tone: 'off', center: true }),
  ];
}

export function picturesList({ pictures }: MenuState, ui: PicturesUi, y: number): Widget[] {
  if (pictures.length === 0) {
    return [
      note(y + 180, 'No pictures yet.'),
      note(y + 226, 'Press Share what I see under Personas: every picture'),
      note(y + 266, 'you take is kept here, to send again.'),
    ];
  }
  const out: Widget[] = [];
  const page = clampPage(ui.picturePage, pictures.length, PICTURES_PER_PAGE);
  pictures.slice(page * PICTURES_PER_PAGE, (page + 1) * PICTURES_PER_PAGE).forEach((shot, i) => {
    const at = cell(i % 2, 2, y + Math.floor(i / 2) * ROW_STRIDE, TILE_H);
    out.push(
      { kind: 'shot', rect: at, target: `picture_view:${shot.id}`, label: shot.unseen ? `New · ${shot.at}` : shot.at, shot },
      button({ ...at, y: at.y + TILE_H + 8, h: UNDER_H }, `picture_attach:${shot.id}`, shot.unseen ? 'New: tap to look' : attachLabel(shot), { tone: shot.attached ? 'on' : 'plain', center: true }),
    );
  });
  pager(out, y + 2 * ROW_STRIDE, page, pageCount(pictures.length, PICTURES_PER_PAGE), 'picture_page:prev', 'picture_page:next');
  return out;
}

/** True when `target` only changes which pictures are shown; `ui` is changed for it. */
export function navigatePictures(target: MenuTarget, ui: PicturesUi, state: MenuState): boolean {
  const [kind, value = ''] = target.split(':');
  if (kind === 'picture_view') {
    ui.pictureView = value;
  } else if (target === 'picture_back') {
    ui.pictureView = null;
  } else if (kind === 'picture_page') {
    ui.picturePage = clampPage(ui.picturePage + (value === 'next' ? 1 : -1), state.pictures.length, PICTURES_PER_PAGE);
  } else {
    return false;
  }
  return true;
}
