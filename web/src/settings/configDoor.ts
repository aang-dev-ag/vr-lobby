/**
 * The config menu: the big window with every setting and the search over them, opened from the wrist menu
 * or the page. This is the door, small enough to be in the page from the start; the window and its content are fetched when first opened.
 */
import type * as THREE from 'three';
import { createFieldInput, type FieldInput } from '../persona/field.ts';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { ServicesModel } from '../services/view.ts';
import type { ConfigActions } from './configContent.ts';
import type { ConfigModel, Editing } from './menuModel.ts';
import { SEARCH } from './search.ts';
import type { ConfigWindow } from './configWindow.ts';
import type { OwnMenu, SettingsMenu } from '../xr/menu/types.ts';
import { DEFAULT_MENU } from './menuDocument.ts';
import { currentProfile } from './menuProfiles.ts';
import { profileView } from './profileView.ts';
import { wristSettings } from './wristSettings.ts';
import type { MenuLayout } from './menuLayout.ts';
import type { SetupAct, SetupView } from './setupChecks.ts';
import type { Registry, SectionId, Setting } from './registry.ts';

/** How often an open menu is looked over for what changed elsewhere. */
const LOOK_MS = 250;
/** How long what the wrist menu shows of the settings is good for: it asks every frame while it is open. */
const WRIST_MS = 120;
/** What is searched for is at most this long. */
const QUERY_MAX = 80;

export interface ConfigDoorPage {
  stage: { scene: THREE.Scene; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  registry: Registry;
  /** Settings of these sections are on show: told whenever the open menu is looked over. */
  shown?: (sections: readonly SectionId[]) => void;
  /** How this player has their menu arranged. */
  layout: () => MenuLayout;
  /** Why a setting of the bridge's was not made or kept, and what is being done or waited for so that one holds. */
  notes?: () => { problem: string; note: string };
  /** What the Services tab lists. */
  services: () => Omit<ServicesModel, 'open'>;
  /** How the setup stands, and what its buttons do; those that only lead to another page of it are not asked for. */
  setup: { view(): SetupView; act(act: SetupAct): void; read(url: string): void };
}

export function createConfigDoor(page: ConfigDoorPage) {
  const field: FieldInput = createFieldInput();
  let window: ConfigWindow | null = null;
  let content: typeof import('./configContent.ts') | null = null;
  let disposed = false;
  /** The tab on show; none yet shows the first. */
  let section = '';
  /** The sub-tab on show, in the window and on the wrist alike; none yet shows the first. */
  let sub = '';
  let query = '';
  let editing: Editing | null = null;
  let problem = '';
  let service: string | null = null;
  let drawn = '';
  /** The tab whose page the wrist menu shows; null: its first page. */
  let wristTab: string | null = null;
  let wristMade: { at: number; menu: SettingsMenu } | null = null;
  let ownMade: { at: number; menu: OwnMenu } | null = null;
  let looked = -Infinity;

  const model = (): ConfigModel => {
    const notes = page.notes?.();
    return { services: { ...page.services(), open: service }, layout: page.layout(), section, sub, settings: page.registry.list(), editing, problem: problem || notes?.problem || '', note: notes?.note ?? '', query, setup: page.setup.view() };
  };

  const render = (fresh = false): void => {
    // Whatever changed shows on the wrist at once too.
    wristMade = ownMade = null;
    if (!window || !content || (!fresh && !window.held)) return;
    const next = model();
    page.shown?.(content.sectionsShown(next));
    const key = content.configKey(next);
    if (!fresh && key === drawn) return;
    drawn = key;
    window.show(content.configContent(next, actions), page.stage.getListenerPose(), fresh);
  };

  const write = (key: string, value: string): void => {
    const why = page.registry.write(key, value);
    problem = why === null ? '' : `Not changed: ${why}`;
    render();
  };

  /** Keeps what was typed and leaves the field. A secret left empty stays as it was. */
  const finish = (): void => {
    const done = editing;
    if (!done) return;
    editing = null;
    field.close();
    // What is searched for stays, with what it found.
    if (done.key === SEARCH) return render();
    const setting = page.registry.find(done.key);
    if (setting && !(setting.kind === 'text' && setting.secret && done.value === '')) write(done.key, done.value);
    render();
  };

  const actions: ConfigActions = {
    service(ref) {
      finish();
      service = ref;
      problem = '';
      render();
    },
    setup(act) {
      if (act === 'pair') {
        const field = page.registry.find('pc.pairing');
        return field && actions.edit(field);
      }
      if (act.startsWith('guide:')) return actions.service(act);
      if (act.startsWith('services:')) return actions.service(act.slice('services:'.length));
      finish();
      page.setup.act(act);
      render();
    },
    read: (url) => page.setup.read(url),
    section(id) {
      finish();
      service = null;
      section = id;
      query = '';
      problem = '';
      render();
    },
    sub(name) {
      finish();
      sub = name;
      problem = '';
      render();
    },
    write(key, value) {
      finish();
      write(key, value);
    },
    edit(setting: Setting) {
      if (editing?.key === setting.key || setting.kind !== 'text') return;
      finish();
      const value = setting.secret ? '' : setting.get();
      editing = { key: setting.key, value, selection: [value.length, value.length] };
      field.open({
        value,
        max: setting.max,
        label: setting.label,
        onChange: (next, selection) => {
          if (!editing) return;
          editing = { key: editing.key, value: next, selection };
          render();
        },
        onSelection: (selection) => {
          if (!editing) return;
          editing = { ...editing, selection };
          render();
        },
        onDone: finish,
      });
      render();
    },
    search() {
      if (editing?.key === SEARCH) return;
      finish();
      problem = '';
      editing = { key: SEARCH, value: query, selection: [0, query.length] };
      field.open({
        value: query,
        max: QUERY_MAX,
        label: 'Search settings',
        // All of it is selected, so that what is said next takes its place.
        selection: [0, query.length],
        onChange: (next, selection) => {
          if (editing?.key !== SEARCH) return;
          // What was dictated came at once: it is selected, so that saying it again says it anew.
          const said = next.length - query.length > 1 && selection[0] === selection[1];
          query = next;
          editing = { key: SEARCH, value: next, selection: said ? [0, next.length] : selection };
          if (said) field.setSelection(0, next.length);
          render();
        },
        onSelection: (selection) => {
          if (editing?.key !== SEARCH) return;
          editing = { ...editing, selection };
          render();
        },
        onDone: finish,
      });
      render();
    },
    select(start, end) {
      field.setSelection(start, end);
      if (editing) editing = { ...editing, selection: [start, end] };
      render();
    },
    clear() {
      if (editing) field.clear();
      // The search field has its Clear also while it is not typed into.
      else query = '';
      render();
    },
    done: finish,
  };

  /** The same menu on the wrist (xr/menu/settingsPage.ts), for a player who has their settings in one place. */
  const wrist = {
    model(nowMs: number): SettingsMenu {
      if (!wristMade || nowMs - wristMade.at >= WRIST_MS) wristMade = { at: nowMs, menu: wristSettings(model(), wristTab) };
      return wristMade.menu;
    },
    /** `tab:<id>`, `sub:<name>`, `back`, `search`, `edit:<key>` or `done`. */
    press(what: string): void {
      const [kind, ...rest] = what.split(':');
      const value = rest.join(':');
      if (kind === 'search') return actions.search();
      if (kind === 'edit') {
        const setting = page.registry.find(value);
        return setting && actions.edit(setting);
      }
      if (kind === 'sub') return actions.sub(value);
      finish();
      if (kind === 'tab') {
        wristTab = value;
        query = '';
        problem = '';
      } else if (kind === 'back') {
        // Out of what was found first, then out of the tab.
        if (query !== '') query = '';
        else wristTab = null;
        problem = '';
      }
      render();
    },
  };

  /** The window was closed: what was typed is kept, as when it is closed from the wrist. */
  const closed = (): void => finish();

  let loading: Promise<void> | null = null;
  /** The window in front of the player; done once it is there, which the first time takes a fetch. */
  const opened = (): Promise<void> => {
    if (window && content) {
      if (!window.open) render(true);
      return Promise.resolve();
    }
    loading ??= Promise.all([import('./configWindow.ts'), import('./configContent.ts')]).then(
      ([windows, contents]) => {
        if (disposed) return;
        content = contents;
        window = windows.createConfigWindow(page.stage.scene, closed);
        render(true);
      },
      (err: unknown) => {
        console.warn('[vr-lobby] the settings menu is not available:', err);
        loading = null;
      },
    );
    return loading;
  };

  const of = (): ScenePanel | null => window?.panel ?? null;
  const panel: ScenePanel = {
    intersect: (origin, direction, holding) => of()?.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => of()?.aim(origin, direction) ?? null,
    clearAim: () => of()?.clearAim(),
    press: () => of()?.press() ?? false,
    release: () => of()?.release(),
    scroll: (dy) => of()?.scroll(dy),
  };

  return {
    panel,
    wrist,
    model,
    /** The menu that is on the wrist, as its settings stand now. */
    own(nowMs: number): OwnMenu {
      if (!ownMade || nowMs - ownMade.at >= WRIST_MS) {
        ownMade = { at: nowMs, menu: profileView(currentProfile() ?? DEFAULT_MENU, model()) };
      }
      return ownMade.menu;
    },
    /** What is on the wrist changed: it is looked up anew. */
    touch: (): void => render(),
    /** Changes a setting as a press in the menu does: why it was not is said in the menu. */
    write: actions.write,
    /** The field being typed into, for the friend who is shown it; null when there is none. */
    get field(): FieldInput | null {
      return editing ? field : null;
    },
    get isOpen(): boolean {
      return window?.open ?? false;
    },
    /** The field's element while it is typed into, for dictation and the quick keys. */
    typing: (): HTMLTextAreaElement | null => (editing ? field.element() : null),
    /** Leaves the field, keeping what was typed: something else was pressed, or is dictated into. */
    blur: finish,
    /** Opens it with the search field typed into, whatever was searched for before selected. */
    search(): Promise<void> {
      return opened().then(() => {
        if (window?.open) actions.search();
      });
    },
    /** Opens it at a tab. */
    open(id: string): void {
      actions.section(id);
      void opened();
    },
    /** Opens it in front of the player, or closes it. */
    toggle(): void {
      if (window?.open) {
        finish();
        window.close();
        return;
      }
      void opened();
    },
    movables: (): Movable[] => window?.panel.movables() ?? [],
    /** What an agent's picture of the room leaves out. */
    groups: (): THREE.Object3D[] => (window ? [window.panel.group] : []),
    update(head: THREE.Vector3, nowMs: number): void {
      if (!window?.open) return;
      if (nowMs - looked >= LOOK_MS) {
        looked = nowMs;
        render();
      }
      window.panel.update(head);
    },
    dispose(): void {
      disposed = true;
      field.close();
      window?.panel.dispose();
    },
  };
}
export type ConfigDoor = ReturnType<typeof createConfigDoor>;
