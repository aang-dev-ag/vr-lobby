/**
 * The Clipboard page of the wrist menu: everything the player dictated, with one-click Paste, and every
 * picture they took for their agent, to attach to what they say next (picturesList.ts).
 */
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, MENU_W, PAD, button, cell, clampPage, note, pageCount, pager, row } from './cells.ts';
import { navigatePictures, picturesHint, picturesList, picturesView, type PicturesUi } from './picturesList.ts';
import type { ClipboardTab, MenuState, MenuTarget } from './types.ts';
import type { Widget } from './widgets.ts';

/** Where in the Clipboard page the menu is. */
export interface ClipboardUi extends PicturesUi {
  clipboardTab: ClipboardTab;
  clipboardPage: number;
  /** The id of the dictated entry opened in detail view, or null for the list. */
  clipboardView: string | null;
}

export const CLIPBOARD_PER_PAGE = 4;
/** The two lists of the page are chosen above them. */
const TABS_H = 64;
const LIST_Y = BODY_Y + TABS_H + GAP;

const ROW_H = 108;
const ROW_STRIDE = 120;
const PASTE_W = 168;
const DELETE_W = 92;
const CLEAR_W = 200;
const DETAIL_DELETE_W = 220;

/** Surrogate-pair-safe single-line preview clipped to `max` code points. */
export function clipPreview(text: string, max = 34): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`;
}

/** Word-wraps `text` into at most `maxLines` lines of up to `width` code points (no canvas measureText needed). */
export function wrapChars(text: string, width = 50, maxLines = 10): string[] {
  const lines: string[] = [];
  let current = '';
  let currentLen = 0;

  const pushWord = (word: string): void => {
    let rest = Array.from(word);
    while (rest.length > 0) {
      if (currentLen === 0) {
        if (rest.length <= width) {
          current = rest.join('');
          currentLen = rest.length;
          return;
        }
        lines.push(rest.slice(0, width).join(''));
        rest = rest.slice(width);
        continue;
      }
      if (currentLen + 1 + rest.length <= width) {
        current = `${current} ${rest.join('')}`;
        currentLen += 1 + rest.length;
        return;
      }
      lines.push(current);
      current = '';
      currentLen = 0;
    }
  };

  for (const word of text.split(/\s+/).filter(Boolean)) pushWord(word);
  if (currentLen > 0) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = clipPreview(kept[maxLines - 1]!, width);
  return kept;
}

function targetPill(rect: Widget['rect'], target: string | null, why: string, detailWhenReady: string): Widget {
  return {
    kind: 'chip',
    rect,
    label: target ? `Paste into: ${clipPreview(target, 32)}` : 'No active text target',
    detail: target ? detailWhenReady : clipPreview(why || 'Click a text field or open a controllable screen', 54),
    level: target ? 'ok' : 'warn',
  };
}

export function clipboardHint(state: MenuState, ui: ClipboardUi): string {
  if (ui.clipboardTab === 'pictures') return picturesHint(state);
  return state.clipboard.items.length ? `${state.clipboard.items.length} saved` : 'what you dictated';
}

function tabs(ui: ClipboardUi, pictures: number, clear: MenuTarget | null): Widget[] {
  const lists = [['text', 'Text'], ['pictures', pictures ? `Pictures (${pictures})` : 'Pictures']] as const;
  const w = INNER_W - CLEAR_W - GAP;
  const out: Widget[] = lists.map(([id, label], i): Widget => ({ kind: 'choice', rect: cell(i, 2, BODY_Y, TABS_H, PAD, w), target: `clipboard_tab:${id}`, label, selected: ui.clipboardTab === id }));
  if (clear) out.push(button({ x: MENU_W - PAD - CLEAR_W, y: BODY_Y, w: CLEAR_W, h: TABS_H }, clear, 'Clear all', { tone: 'off', center: true }));
  return out;
}

export function clipboardPage(state: MenuState, ui: ClipboardUi): Widget[] {
  if (ui.clipboardTab === 'pictures') {
    const viewed = picturesView(state, ui);
    if (viewed) return viewed;
    return [...tabs(ui, state.pictures.length, state.pictures.length ? 'picture_clear' : null), ...picturesList(state, ui, LIST_Y)];
  }
  const { target, note: why, items } = state.clipboard;
  const y = BODY_Y;
  const entry = ui.clipboardView ? items.find((e) => e.id === ui.clipboardView) : undefined;
  if (entry) {
    const out: Widget[] = [
      button({ x: PAD, y, w: 220, h: 72 }, 'clipboard_back', '‹ Back', { center: true }),
      { kind: 'text', style: 'label', text: `${entry.at} · ${entry.where}`, rect: { x: PAD + 240, y: y + 20, w: INNER_W - 240, h: 32 } },
      targetPill(row(y + 84, 68), target, why, 'Press Paste below to insert this text'),
    ];
    wrapChars(entry.text).forEach((line, i) => {
      out.push({ kind: 'text', style: 'body', text: line, rect: row(y + 168 + i * 44, 38) });
    });
    const actionY = BODY_BOTTOM - 96;
    out.push(
      button(
        { x: PAD, y: actionY, w: INNER_W - DETAIL_DELETE_W - GAP, h: 92 },
        `clipboard_paste:${entry.id}`,
        'Paste',
        {
          tone: target ? 'main' : 'plain',
          dim: !target,
          status: target ? `Into ${clipPreview(target, 32)}` : 'Copies to browser clipboard',
          center: true,
        },
      ),
      button({ x: MENU_W - PAD - DETAIL_DELETE_W, y: actionY, w: DETAIL_DELETE_W, h: 92 }, `clipboard_delete:${entry.id}`, 'Delete', {
        tone: 'off',
        center: true,
      }),
    );
    return out;
  }

  if (items.length === 0) {
    return [
      ...tabs(ui, state.pictures.length, null),
      targetPill(row(LIST_Y, 68), target, why, 'Dictate something to keep it here'),
      note(y + 220, 'Nothing dictated yet.'),
      note(y + 266, 'Hold A/X (or Talk below) to dictate — everything'),
      note(y + 306, 'you say is kept here so you can paste it anywhere.'),
    ];
  }

  const out: Widget[] = [
    ...tabs(ui, state.pictures.length, 'clipboard_clear'),
    targetPill(row(LIST_Y, 68), target, why, 'Tap Paste on any line to insert it'),
  ];
  const listY = LIST_Y + 80;
  const page = clampPage(ui.clipboardPage, items.length, CLIPBOARD_PER_PAGE);
  const cardW = INNER_W - PASTE_W - DELETE_W - 2 * GAP;
  items.slice(page * CLIPBOARD_PER_PAGE, (page + 1) * CLIPBOARD_PER_PAGE).forEach((item, i) => {
    const ry = listY + i * ROW_STRIDE;
    out.push(
      button({ x: PAD, y: ry, w: cardW, h: ROW_H }, `clipboard_view:${item.id}`, clipPreview(item.text), {
        status: `${item.at} · ${item.where}`,
        arrow: true,
      }),
      button({ x: PAD + cardW + GAP, y: ry, w: PASTE_W, h: ROW_H }, `clipboard_paste:${item.id}`, 'Paste', {
        tone: target ? 'main' : 'plain',
        dim: !target,
        center: true,
      }),
      button({ x: MENU_W - PAD - DELETE_W, y: ry, w: DELETE_W, h: ROW_H }, `clipboard_delete:${item.id}`, '✕', { center: true }),
    );
  });
  pager(
    out,
    listY + CLIPBOARD_PER_PAGE * ROW_STRIDE + 8,
    page,
    pageCount(items.length, CLIPBOARD_PER_PAGE),
    'clipboard_page:prev',
    'clipboard_page:next',
  );
  return out;
}

/** True when `target` only changes what this page shows; `ui` is changed for it. */
export function navigateClipboard(target: MenuTarget, ui: ClipboardUi, state: MenuState): boolean {
  const [kind, value = ''] = target.split(':');
  if (kind === 'clipboard_tab') {
    ui.clipboardTab = value as ClipboardTab;
  } else if (navigatePictures(target, ui, state)) {
    return true;
  } else if (kind === 'clipboard_view') {
    ui.clipboardView = value;
  } else if (target === 'clipboard_back') {
    ui.clipboardView = null;
  } else if (kind === 'clipboard_page') {
    ui.clipboardPage = clampPage(ui.clipboardPage + (value === 'next' ? 1 : -1), state.clipboard.items.length, CLIPBOARD_PER_PAGE);
  } else {
    return false;
  }
  return true;
}
