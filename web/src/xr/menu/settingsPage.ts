/**
 * The Settings page of the wrist menu, for a player who has every setting in this one menu
 * (settings/menuLayout.ts): the search, the tabs as pages of their own, and the settings at hand on the first.
 * A page that is longer than the menu goes on with Next. Pure functions over what the settings say there is
 * (settings/wristSettings.ts).
 */
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, PAD, button, cell, clampPage, note, pager, row } from './cells.ts';
import type { MenuTarget, SettingRow, SettingsMenu } from './types.ts';
import type { Rect, Widget } from './widgets.ts';

export const ROW_H = 80;
/** Between one line and the next. */
export const CELL_GAP = 8;
const ROW_GAP = CELL_GAP;
export const HEADING_H = 30;
const LABEL_H = 34;
const CELL_H = 68;
export const PAGER_H = 64;
/** A choice with more options than fit in so many lines goes on as a further row. */
const CHOICE_LINES = 4;
const STEP_W = 110;
/** In less than a whole line, − and + are this wide. */
const STEP_NARROW_W = 68;
/** Less than this between them leaves no room for a slider. */
const SLIDER_MIN_W = 200;
/** A letter of an option is about so wide, and the option keeps so much round its name. */
const LETTER_W = 17;
const OPTION_PAD = 24;
/** A short button at the right of a line that is only read. */
const SIDE_W = 84;
/** Sub-tabs side by side; more go on in a further line. */
const SUBS_PER_LINE = 4;

/** Something of a page with its height, placed once it is known where. */
export interface Block {
  h: number;
  /** A heading stays with what follows it. */
  heading?: true;
  at: (y: number) => Widget[];
}

/** Where across the menu something is laid out. */
export interface Span {
  x: number;
  w: number;
}
const LINE: Span = { x: PAD, w: INNER_W };

/** How many options stand side by side: fewer where their names are long. */
function perLine(options: ReadonlyArray<{ name: string }>): number {
  const longest = options.reduce((max, o) => Math.max(max, o.name.length), 0);
  if (longest > 16) return 2;
  return options.length <= 4 && longest <= 12 ? options.length : 3;
}

/** So many options are gone through press by press; more are on a page of their own. */
const STEPPED = 3;

/** A choice without room for its options side by side: pressed, it goes on to the next, or shows them all. */
function nextChoice(setting: Extract<SettingRow, { kind: 'choice' }>, span: Span): Block[] {
  const { options } = setting;
  const now = options.findIndex((o) => o.value === setting.value);
  const next = options[(now + 1) % Math.max(1, options.length)];
  return [{ h: ROW_H, at: (y) => [button({ ...span, y, h: ROW_H }, options.length > STEPPED ? `own_choose:${setting.key}` : next ? `set:${setting.key}=${next.value}` : null, setting.label, { status: options[now]?.name ?? 'Press to choose', arrow: true })] }];
}

function choiceBlocks(setting: Extract<SettingRow, { kind: 'choice' }>, span: Span): Block[] {
  const per = perLine(setting.options);
  const longest = setting.options.reduce((max, o) => Math.max(max, o.name.length), 0);
  if (span.w < INNER_W / 1.5 && (setting.options.length > per || span.w / per < longest * LETTER_W + OPTION_PAD)) return nextChoice(setting, span);
  const each = per * CHOICE_LINES;
  const blocks: Block[] = [];
  for (let from = 0; from < setting.options.length || from === 0; from += each) {
    const options = setting.options.slice(from, from + each);
    const lines = Math.max(1, Math.ceil(options.length / per));
    const label = `${setting.label}${setting.note ? ` · ${setting.note}` : ''}${from > 0 ? ' (more)' : ''}`;
    blocks.push({
      h: LABEL_H + lines * (CELL_H + ROW_GAP) - ROW_GAP,
      at: (y) => [
        { kind: 'text', style: 'body', text: label, rect: { ...span, y, h: LABEL_H - 4 } },
        ...options.map((option, i): Widget => ({
          kind: 'choice',
          rect: cell(i % per, per, y + LABEL_H + Math.floor(i / per) * (CELL_H + ROW_GAP), CELL_H, span.x, span.w),
          target: `set:${setting.key}=${option.value}`,
          label: option.name,
          selected: option.value === setting.value,
        })),
      ],
    });
    if (setting.options.length === 0) break;
  }
  return blocks;
}

/** A number: a slider to pull along, and − and + for a step at a time. */
function numberWidgets(setting: Extract<SettingRow, { kind: 'number' }>, r: Rect): Widget[] {
  const stepW = r.w < INNER_W ? STEP_NARROW_W : STEP_W;
  const wide = r.w - 2 * (stepW + GAP);
  const step = (x: number, to: string | null, sign: string): Widget => button({ x, y: r.y, w: stepW, h: r.h }, to === null ? null : `set:${setting.key}=${to}`, sign, { center: true, dim: to === null });
  const middle: Rect = { ...r, x: r.x + stepW + GAP, w: wide };
  return [
    step(r.x, setting.down, '−'),
    wide < SLIDER_MIN_W
      ? button(middle, null, setting.label, { status: setting.shown, center: true })
      : { kind: 'slider', rect: middle, target: `slide:${setting.key}`, label: setting.label, shown: setting.shown, range: setting.range },
    step(r.x + stepW + 2 * GAP + wide, setting.up, '+'),
  ];
}

/** A setting as it is laid out `span` across: the whole line where it is not said. `high`: how high a switch or a button is. */
export function blocksOf(setting: SettingRow, span: Span = LINE, high = ROW_H): Block[] {
  const row = (y: number, h: number) => ({ ...span, y, h });
  switch (setting.kind) {
    case 'heading':
      return [{ h: HEADING_H, heading: true, at: (y) => [{ kind: 'text', style: 'heading', text: setting.text, rect: row(y, HEADING_H) }] }];
    case 'toggle':
      return [{ h: high, at: (y) => [{ kind: 'toggle', rect: row(y, high), target: `set:${setting.key}=${setting.on ? 'off' : 'on'}`, label: setting.label, status: setting.note ?? setting.says ?? (setting.on ? 'On' : 'Off'), on: setting.on }] }];
    case 'choice':
      return choiceBlocks(setting, span);
    case 'number':
      return [{ h: ROW_H, at: (y) => numberWidgets(setting, row(y, ROW_H)) }];
    case 'text':
      // Pressed, it is typed or dictated into; pressed again, what was typed is kept.
      return [{ h: ROW_H, at: (y) => [button(row(y, ROW_H), setting.typing ? 'cfg:done' : `cfg:edit:${setting.key}`, setting.label, { status: setting.typing ? `${setting.value}▍  hold Talk and say it, then press here` : setting.value || 'Press to write', tone: setting.typing ? 'on' : 'plain' })] }];
    case 'action':
      return [{ h: high, at: (y) => [button(row(y, high), setting.twice ? `arm:${setting.key}` : `set:${setting.key}=run`, setting.label, { status: setting.note ?? (setting.twice ? 'Press twice' : setting.button === setting.label ? '' : setting.button), arrow: true })] }];
    default: {
      const side = setting.side ?? [];
      const wide = span.w - side.length * (SIDE_W + GAP);
      return [
        {
          h: ROW_H,
          at: (y) => [
            button({ x: span.x, y, w: wide, h: ROW_H }, null, setting.label, { status: setting.value, dim: side.length === 0 }),
            ...side.map((s, i) => button({ x: span.x + wide + GAP + i * (SIDE_W + GAP), y, w: SIDE_W, h: ROW_H }, `set:${s.key}=run`, s.label, { center: true })),
          ],
        },
      ];
    }
  }
}

/** The blocks by page: as many as fit in `room`, a heading never last. */
export function paged<B extends Block>(blocks: readonly B[], room: number): B[][] {
  const pages: B[][] = [[]];
  let used = 0;
  blocks.forEach((block, i) => {
    const page = pages.at(-1)!;
    // A heading asks for room for what it stands over as well.
    const needs = block.h + (block.heading && blocks[i + 1] ? ROW_GAP + blocks[i + 1]!.h : 0);
    if (page.length > 0 && used + needs > room) {
      pages.push([block]);
      used = block.h + ROW_GAP;
    } else {
      page.push(block);
      used += block.h + ROW_GAP;
    }
  });
  return pages;
}

/** How many pages the rows of `menu` take, for the menu to keep its place within them. */
export function settingsPage(menu: SettingsMenu, wanted: number): Widget[] {
  const out: Widget[] = [];
  let y = BODY_Y;
  const found = menu.searching || menu.query.trim() !== '';
  if (found) {
    out.push(button({ x: PAD, y, w: 200, h: ROW_H }, 'cfg:back', '‹ Back', { center: true }));
    out.push(button({ x: PAD + 200 + GAP, y, w: INNER_W - 200 - GAP, h: ROW_H }, 'config_search', menu.query || 'Say or type what you want to change', { status: menu.searching ? 'Listening: say it again to change it' : 'Press to search again', tone: menu.searching ? 'on' : 'plain' }));
    y += ROW_H + GAP;
  } else if (menu.tab) {
    out.push(button({ x: PAD, y, w: 300, h: 64 }, 'cfg:back', '‹ All settings', { center: true }));
    out.push({ kind: 'text', style: 'body', text: menu.tab.label, rect: { x: PAD + 300 + GAP, y: y + 14, w: INNER_W - 300 - GAP, h: 36 } });
    y += 64 + GAP;
    // Its sub-tabs: the one on show is lit, and the rows under them are that one's.
    const subs = menu.subs ?? [];
    const per = Math.min(subs.length, SUBS_PER_LINE);
    subs.forEach((name, i) => out.push({ kind: 'choice', rect: cell(i % per, per, y + Math.floor(i / per) * (CELL_H + ROW_GAP), CELL_H), target: `cfg:sub:${name}`, label: name, selected: name === menu.sub }));
    if (subs.length > 0) y += Math.ceil(subs.length / per) * (CELL_H + ROW_GAP) + GAP - ROW_GAP;
  } else {
    out.push(button(row(y, ROW_H), 'config_search', 'Find a setting', { status: 'Press, then say it', tone: 'main', arrow: true }));
    y += ROW_H + GAP;
    const per = 3;
    menu.tabs.forEach((tab, i) => out.push(button(cell(i % per, per, y + Math.floor(i / per) * (CELL_H + ROW_GAP), CELL_H), `cfg:tab:${tab.id}`, tab.label, { center: true, arrow: true })));
    y += Math.ceil(menu.tabs.length / per) * (CELL_H + ROW_GAP) + GAP - ROW_GAP;
  }
  if (menu.problem) {
    out.push(note(y, menu.problem));
    y += LABEL_H + ROW_GAP;
  }
  const rows: readonly SettingRow[] = !found && !menu.tab && menu.rows.length > 0 ? [{ kind: 'heading', text: 'At hand' }, ...menu.rows] : menu.rows;
  if (found && !menu.searching && rows.length === 0) out.push(note(y + 8, `Nothing found for “${menu.query.trim()}”: say it in other words`));
  const blocks = rows.flatMap((row) => blocksOf(row));
  const whole = paged(blocks, BODY_BOTTOM - y);
  // More than fits: the pages are shorter by the row that turns them.
  const pages = whole.length > 1 ? paged(blocks, BODY_BOTTOM - y - PAGER_H - GAP) : whole;
  const page = clampPage(wanted, pages.length, 1);
  for (const block of pages[page] ?? []) {
    out.push(...block.at(y));
    y += block.h + ROW_GAP;
  }
  pager(out, BODY_BOTTOM - PAGER_H, page, pages.length, 'cfg_page:prev' satisfies MenuTarget, 'cfg_page:next');
  return out;
}
