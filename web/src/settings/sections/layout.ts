/**
 * The menu builder: the Layout tab, where a player arranges their own menu in the menu itself. A look to start
 * from, the pages with what is on each (moved up and down, taken off), and everything there is to add, ticked
 * where it is on the page already. It edits the player's own document (menuLayout.ts, docs/MENU-LAYOUT.md),
 * which is theirs alone and kept in their browser; an agent writes the same document with `menu.document`.
 *
 * It is made of settings like any tab, so the wrist menu and the window show it with what they have.
 */
import { add, addPage, draftOf, drop, entries, has, itemLabel, layoutOf, move, movePage, palette, remove, removePage, renamePage, ROOM_TABS, type Draft, type Target } from '../layoutEdit.ts';
import { arrangement, ARRANGEMENTS, layoutDocument, LAYOUT_LIMITS, menuLayout, named, parseLayout, placeable, setArrangement, setLayoutDocument, type ArrangementId } from '../menuLayout.ts';
import type { Option, SectionId, Setting } from '../registry.ts';

/** What an agent that writes a player's arrangement is told, with the setting. */
const FORMAT =
  'JSON on one line: {"version":1,"wrist":"all"|"quick","home":[keys],"tabs":[{"label":"…","groups":[{"label":"…","keys":[…]}]}]}. ' +
  '"wrist":"all" has every setting in the wrist menu itself, "quick" only those at hand, with all of them in a window. "home" (optional): the keys at hand. ' +
  '"tabs" (optional): the tabs; a key may end in * for all that begin so, and "@sound/Your voice" or "@sound/*" takes a group or a whole tab of the room\'s own menu; ' +
  'what is left out stands under a last tab, More, and the Layout tab is always there. Setting it arranges the menu by it; empty takes it away. ' +
  'The player builds the same document on the Layout tab.';

const LOOK = 'Look';
const PAGES = 'Pages';
const ADD = 'Add';
const HOME = 'home';
/** How long the list of all settings is good for: the builder is asked for with them, many times a second. */
const ALL_MS = 500;

const LOOKS: Readonly<Record<ArrangementId, string>> = {
  split: 'a few settings on the wrist, all of them in a window',
  one: 'every setting in the wrist menu, the room\'s tabs',
  short: 'every setting in the wrist menu, the daily ones on two pages',
  mine: 'your own, built under Pages and Add',
};

/** `all`: every setting of the page, the builder's own among them or not. */
export function layoutSettings(all: () => readonly Setting[]): Setting[] {
  return builder(all).settings();
}

/** One builder for a page: which page it works on and what it last could not do stay between the askings. */
const builders = new WeakMap<() => readonly Setting[], ReturnType<typeof createBuilder>>();
function builder(all: () => readonly Setting[]): ReturnType<typeof createBuilder> {
  let made = builders.get(all);
  if (!made) builders.set(all, (made = createBuilder(all)));
  return made;
}

function createBuilder(all: () => readonly Setting[]) {
  /** The page being built: the settings at hand, or a page by its place. */
  let target: Target = 0;
  /** The tab of the room's menu whose parts are offered. */
  let from: SectionId = ROOM_TABS[0]!.id;
  let problem = '';
  let listed: { at: number; settings: readonly Setting[] } | null = null;
  let inside = false;

  /** Every setting but the builder's own. Asking for them asks the builder too, which then has none. */
  const others = (): readonly Setting[] => {
    if (inside) return [];
    const now = performance.now();
    if (listed && now - listed.at < ALL_MS) return listed.settings;
    inside = true;
    try {
      listed = { at: now, settings: all().filter((s) => s.section !== 'layout') };
    } finally {
      inside = false;
    }
    return listed.settings;
  };

  const draft = (): Draft => draftOf(menuLayout(), others());

  /** Makes the step and keeps the document, which from then on is the player's own. */
  const apply = (step: (draft: Draft) => Draft): void => {
    const text = JSON.stringify(layoutOf(step(draft())));
    const parsed = parseLayout(text);
    if ('error' in parsed) {
      problem = `Not done: ${parsed.error}`;
      return;
    }
    problem = '';
    setLayoutDocument(text);
  };

  const here = (d: Draft): Target => (target === HOME || target < d.pages.length ? target : Math.max(0, d.pages.length - 1));

  const targets = (): Option[] => [{ value: HOME, name: 'At hand' }, ...draft().pages.map((page, i) => ({ value: String(i), name: page.label }))];
  const aim = (value: string): void => {
    target = value === HOME ? HOME : Number(value);
  };
  const aimed = (): string => String(here(draft()));

  /** The chips of the palette: ticked where the thing is on the page; pressed, it is put on or taken off. */
  const chips = (things: ReadonlyArray<{ entry: string; name: string }>): Option[] => {
    const d = draft();
    return things.map(({ entry, name }) => ({ value: entry, name: `${has(d, here(d), entry) ? '✓' : '+'} ${name}` }));
  };
  const toggle = (entry: string): void =>
    apply((d) => {
      const to = here(d);
      return has(d, to, entry) ? drop(d, to, entry) : add(d, to, entry, to === HOME ? '' : d.pages[to]!.label);
    });

  function settings(): Setting[] {
    if (inside) return [];
    const d = draft();
    const to = here(d);
    const name = to === HOME ? 'At hand' : (d.pages[to]?.label ?? '');
    const at = (key: string, sub: string, group: string, label: string, help?: string, keywords?: string) => ({ key, section: 'layout' as const, sub, group, label, ...(help ? { help } : {}), ...(keywords ? { keywords } : {}) });
    const run = (key: string, sub: string, group: string, label: string, button: string, step: () => void, more: { beside?: string; danger?: true; help?: string } = {}): Setting => ({ ...at(key, sub, group, label, more.help), ...(more.beside ? { beside: more.beside, listed: true as const } : {}), ...(more.danger ? { danger: true as const } : {}), kind: 'action', button: () => button, run: step });

    const look: Setting[] = [
      {
        ...at('menu.arrangement', LOOK, 'Look', 'Menu look', `Now: ${LOOKS[arrangement()]}. Yours alone: your friend has their own`, 'layout arrangement wrist settings window one place together single style arrange organize organise tabs custom my own menus simple preset classic short'),
        kind: 'choice',
        options: () => ARRANGEMENTS.map(({ id, name: value }) => ({ value: id, name: value })),
        get: arrangement,
        set(id) {
          // Their own starts as a copy of the look they have.
          if (id === 'mine' && layoutDocument() === '') return apply((now) => now);
          setArrangement(id as ArrangementId);
        },
      },
      {
        ...at('layout.wrist', LOOK, 'Look', 'Where all settings are', 'Changing it makes the look your own', 'window wrist one place separate'),
        kind: 'choice',
        options: () => [{ value: 'all', name: 'In the wrist menu' }, { value: 'quick', name: 'In a window' }],
        get: () => menuLayout().wrist,
        set: (wrist) => apply((now) => ({ ...now, wrist: wrist === 'quick' ? 'quick' : 'all' })),
      },
      {
        ...at('menu.document', LOOK, 'Look', 'Your own menu arrangement', FORMAT),
        // Written by the player's agent as they tell it; the player builds it under Pages and Add.
        hidden: true,
        kind: 'text',
        max: LAYOUT_LIMITS.chars,
        check: (text) => {
          const parsed = text === '' ? null : parseLayout(text);
          return parsed && 'error' in parsed ? parsed.error : null;
        },
        get: layoutDocument,
        set: setLayoutDocument,
      },
      run('layout.reset', LOOK, 'Start over', 'Menu as the room has it', 'Start over', () => {
        setLayoutDocument('');
        setArrangement('split');
        target = 0;
        problem = '';
      }, { danger: true, help: 'Takes your own arrangement away. Every setting stays as it is' }),
    ];

    const list = entries(d, to);
    const shown = (entry: string): string => {
      const count = named(others().filter(placeable), [entry]).length;
      if (entry.startsWith('@')) return count === 1 ? '1 setting' : `${count} settings`;
      return count === 0 ? 'Not there now' : 'One setting';
    };
    const items: Setting[] = list.flatMap((entry, i): Setting[] => {
      const label = `${i + 1}. ${itemLabel(to === HOME ? { key: entry, group: '' } : d.pages[to]!.items[i]!, others())}`;
      const key = `layout.item.${i}`;
      return [
        { ...at(key, PAGES, 'On this page', label), listed: true, kind: 'info', get: () => shown(entry) },
        run(`layout.up.${i}`, PAGES, 'On this page', `Up: ${label}`, '▲', () => apply((now) => move(now, here(now), i, -1)), { beside: key }),
        run(`layout.down.${i}`, PAGES, 'On this page', `Down: ${label}`, '▼', () => apply((now) => move(now, here(now), i, 1)), { beside: key }),
        run(`layout.off.${i}`, PAGES, 'On this page', `Take off: ${label}`, '×', () => apply((now) => remove(now, here(now), i)), { beside: key }),
      ];
    });
    const none: Setting[] = list.length > 0 ? [] : [{ ...at('layout.item.none', PAGES, 'On this page', `Nothing on ${name} yet`), kind: 'info', get: () => 'Put things on it under Add' }];

    const page: Setting[] =
      to === HOME
        ? []
        : [
            { ...at('layout.page_name', PAGES, 'Change pages', 'Name of this page'), kind: 'text', max: LAYOUT_LIMITS.label, check: (value) => (value.trim() === '' ? 'a page has a name' : null), get: () => name, set: (value) => apply((now) => renamePage(now, to, value.trim())) },
            { ...at('layout.page_place', PAGES, 'Change pages', 'Place of this page'), kind: 'info', get: () => `${to + 1} of ${d.pages.length}` },
            run('layout.page_earlier', PAGES, 'Change pages', 'Move this page earlier', '◀', () => {
              apply((now) => movePage(now, to, -1));
              if (to > 0 && problem === '') target = to - 1;
            }, { beside: 'layout.page_place' }),
            run('layout.page_later', PAGES, 'Change pages', 'Move this page later', '▶', () => {
              apply((now) => movePage(now, to, 1));
              if (to < d.pages.length - 1 && problem === '') target = to + 1;
            }, { beside: 'layout.page_place' }),
            run('layout.page_remove', PAGES, 'Change pages', 'Remove this page', 'Remove', () => apply((now) => removePage(now, to)), { danger: true, help: 'What was on it is under More' }),
          ];

    const pages: Setting[] = [
      { ...at('layout.page', PAGES, 'Pages', 'Page to build', 'At hand: the first page of your wrist menu', 'target column tab which'), kind: 'choice', options: targets, get: aimed, set: aim },
      ...items,
      ...none,
      ...page,
      {
        ...at('layout.new_page', PAGES, 'Change pages', 'Add a page', 'Its name. Then put things on it under Add', 'new tab column create'),
        kind: 'text',
        max: LAYOUT_LIMITS.label,
        check: (value) => (value.trim() === '' ? 'a page has a name' : null),
        get: () => '',
        set(value) {
          apply((now) => addPage(now, value.trim()));
          if (problem === '') target = draft().pages.length - 1;
        },
      },
    ];

    const parts = palette(others(), from);
    const adding: Setting[] = [
      // Which page is built is chosen under Pages; what is pressed here goes to its bottom.
      { ...at('layout.add_to', ADD, 'Add to this page', `Adding to ${name}`, 'Press a thing below to put it at the bottom of this page; press a ticked one to take it off'), kind: 'info', get: () => 'Press + to add, ✓ to take off. Another page: under Pages' },
      {
        ...at('layout.from', ADD, 'Add to this page', 'Parts of', 'The tab of the room\'s menu to pick groups and settings from'),
        kind: 'choice',
        options: () => ROOM_TABS.map(({ id, label }) => ({ value: id, name: label })),
        get: () => from,
        set: (id) => void (from = id as SectionId),
      },
      ...(to === HOME || parts.groups.length === 0 ? [] : [{ ...at('layout.add_group', ADD, 'Add to this page', 'Groups'), listed: true as const, kind: 'choice' as const, options: () => chips(parts.groups.map(({ ref, name: group }) => ({ entry: ref, name: group }))), get: () => '', set: toggle }]),
      ...(parts.settings.length === 0 ? [] : [{ ...at('layout.add_setting', ADD, 'Add to this page', 'Single settings'), listed: true as const, kind: 'choice' as const, options: () => chips(parts.settings.map((s) => ({ entry: s.key, name: s.label }))), get: () => '', set: toggle }]),
      // At hand are single settings.
      ...(to === HOME ? [] : [{ ...at('layout.add_tab', ADD, 'Add to this page', 'Whole tabs', 'A tab of the room\'s menu, as the room has it'), listed: true as const, kind: 'choice' as const, options: () => chips(ROOM_TABS.map(({ id, label }) => ({ entry: `@${id}/*`, name: label }))), get: () => '', set: toggle }]),
    ];

    // Why the last step was not made stands on every sub-tab.
    const said: Setting[] = problem === '' ? [] : [{ key: 'layout.problem', section: 'layout', group: 'Start over', label: 'The menu builder says', kind: 'info', get: () => problem }];
    return [...look, ...pages, ...adding, ...said];
  }

  return { settings };
}
