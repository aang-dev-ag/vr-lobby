/** What the app gives the menu: what each press does, and the panels that stand in the room showing it. */
import { WristMenu, viewRect } from '../wristMenu.ts';
import { VIEW_TITLES, type MenuState, type MenuTarget, type MenuView } from './types.ts';

type Plain = Exclude<MenuTarget, `${string}:${string}`>;
type Kind = Extract<MenuTarget, `${string}:${string}`> extends `${infer K}:${string}` ? K : never;

/** Presses the menu passes on: one with no value of its own, or a kind with what comes after its colon. */
export type MenuActions = Record<Exclude<Plain, 'agent_back' | 'bridge_back' | 'clipboard_back' | 'picture_back'>, () => void> &
  Record<Extract<Kind, 'pull' | 'saved_game' | 'try' | 'screen_source' | 'layout' | 'bridge_set' | 'background' | 'provider' | 'model' | 'effort' | 'clipboard_paste' | 'clipboard_delete' | 'picture_attach' | 'picture_delete'>, (value: string) => void> & {
    /** `setting:<key>:<value>`, with the whole target. */
    setting: (target: MenuTarget) => void;
  };

export function pressMenu(target: MenuTarget, actions: MenuActions): void {
  const colon = target.indexOf(':');
  if (colon < 0) return (actions[target as keyof MenuActions] as (() => void) | undefined)?.();
  const kind = target.slice(0, colon);
  if (kind === 'setting') return actions.setting(target);
  (actions[kind as keyof MenuActions] as ((value: string) => void) | undefined)?.(target.slice(colon + 1));
}

const isView = (view: string): view is MenuView => Object.hasOwn(VIEW_TITLES, view);

export interface PanelDeps {
  backdrop: () => string;
  thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  state: () => MenuState | null;
  press: (target: MenuTarget) => void;
}

/** A panel in the room that is the menu, or a page of it, as screen/pinnedPanels.ts takes one; null for another name. */
export function menuPanel(name: string, deps: PanelDeps) {
  if (!isView(name)) return null;
  const menu = new WristMenu(deps.backdrop(), deps.thumbnails, deps.press, false);
  return {
    // With only personas, the page of agents is theirs.
    title: name === 'agent' && deps.state()?.personasOnly ? 'Personas' : VIEW_TITLES[name],
    canvas: menu.picture,
    area: viewRect(name),
    render: () => {
      const state = deps.state();
      if (state) menu.setState(state);
      menu.setSelected(deps.backdrop());
      return menu.renderView(name);
    },
    point: (at: { u: number; v: number } | null) => menu.pointAtView(name, at),
    down: () => menu.press(),
    up: () => menu.release(),
    dispose: () => menu.dispose(),
  };
}

/** What builds before this one called the panels they had standing in the room. */
const OLD_VIEWS: Readonly<Record<string, MenuView>> = {
  games: 'play',
  try: 'play',
  backgrounds: 'room',
  screen: 'screens',
  diagnostics: 'status',
};

/** The stored list of panels that stand in the room, with the views of an older build under their names of today. */
export function migratePinnedViews(stored: string): string {
  try {
    const views: unknown = JSON.parse(stored);
    if (!Array.isArray(views)) return stored;
    const renamed = views.map((v) => (typeof v === 'string' && Object.hasOwn(OLD_VIEWS, v) ? OLD_VIEWS[v] : v));
    return JSON.stringify([...new Set(renamed)]);
  } catch {
    return stored;
  }
}
