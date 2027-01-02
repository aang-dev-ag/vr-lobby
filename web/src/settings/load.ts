/**
 * Everything of the config map that is not needed for the page's first download (lazy.ts): the map itself,
 * what the agents and the wrist menu have of it, the config menu, and the way into the menu editor.
 */
import type * as THREE from 'three';
import { facing, type Placement } from '../screen/layout.ts';
import { openSpot } from '../scene/openSpot.ts';
import { panelScreenId, panelWidth, type PanelSource } from '../screen/pinnedPanels.ts';
import { createSharing, type SharingDeps } from '../screen/sharing.ts';
import { soundSwitch } from '../screen/soundSwitch.ts';
import { serviceCatalog } from '../services/catalog.ts';
import { services } from '../services/store.ts';
import type { ThingOption } from '../ui/thingOption.ts';
import type { MenuState } from '../xr/menu/types.ts';
import { createAgentSettings, type Question } from './agentAccess.ts';
import { createConfigDoor, type ConfigDoorPage } from './configDoor.ts';
import type { EditorStart, MenuEditor } from './menuEditor.ts';
import { menuOptions } from './menuGizmo.ts';
import { settingsPlace } from './menuProfiles.ts';
import { createPageSettings, type PageAccess } from './pageSettings.ts';
import { setupView, type SetupAct, type SetupFacts } from './setupChecks.ts';
import { quickSettings } from './quick.ts';

export type SettingsPage = Omit<PageAccess, 'sharing'> & {
  /** What the switches that share the screens and the sound work with. */
  shares: SharingDeps;
  stage: ConfigDoorPage['stage'] & { screens: { get(owner: 'local', id: string): { group: THREE.Object3D } | null } };
  /** Asks the player whether an agent may (approval/settingQuestion.ts). */
  ask: (question: Question) => Promise<boolean>;
  /** A setting changed, or the map has arrived. */
  changed: () => void;
  /** What the Setup tab is told, without the services, and what its buttons do. */
  setup: { facts(): Omit<SetupFacts, 'services'>; act(act: SetupAct): void; read(url: string): void };
  /** The panels that stand in the room, for the menu editor to be one of them. */
  panels: () => { pin: (view: string, placement: Placement | null) => string | null };
  /** What the wrist menu is told of the lobby. */
  menuState: () => MenuState | null;
  status: (text: string) => void;
};

/** The menu editor, as screen/pinnedPanels.ts calls a panel. */
const EDITOR = 'menu_editor';
/**
 * It opens this far in front of the player, its middle at the height of their eyes: lower, the desk would be in it.
 * Where something stands there, as the menu it was opened from does, it goes beside or before that (openSpot.ts).
 */
const EDITOR_FAR_M = 1;
/** It is full of small things to take hold of: less of it may be covered than of a window (openSpot.ts). */
const EDITOR_COVERED = 0.03;

export function makeSettings(page: SettingsPage) {
  let editors: typeof import('./menuEditor.ts') | null = null;
  let editor: MenuEditor | null = null;
  let start: EditorStart = null;

  const edit = (what: EditorStart): void => {
    void import('./menuEditor.ts').then(
      (module) => {
        editors = module;
        start = what;
        editor?.open(what);
        const { pos, forward } = page.stage.getListenerPose();
        const width = panelWidth(EDITOR);
        const self = page.stage.screens.get('local', panelScreenId(EDITOR))?.group ?? page.stage.scene;
        const spot = openSpot(self, { head: pos, forward, turn: 0, distance: EDITOR_FAR_M, y: pos.y, width, height: width * module.EDITOR_ASPECT, covered: EDITOR_COVERED });
        const heading = Math.atan2(forward.x, -forward.z) + spot.turn;
        const at: Placement['pos'] = [pos.x + Math.sin(heading) * spot.distance, pos.y, pos.z - Math.cos(heading) * spot.distance];
        // Nearer, it is smaller by as much: it looks as large, and its handles are as easy to point at.
        const size = (width * spot.distance) / EDITOR_FAR_M;
        const { yaw } = facing(at, [pos.x, pos.y, pos.z]);
        if (!page.panels().pin(EDITOR, { pos: at, yaw, pitch: 0, size })) page.status('No room for the menu editor: close a screen first');
      },
      (err: unknown) => console.warn('[vr-lobby] the menu editor is not available:', err),
    );
  };

  // Put onto the page itself: some of what it gives is looked up anew each time, which a copy would not do.
  const sharing = createSharing(page.shares);
  const registry = createPageSettings(Object.assign(page, { sharing }), () => edit(null), page.changed);
  const door = createConfigDoor({
    stage: page.stage,
    registry,
    shown: (sections) => {
      if (sections.includes('games')) page.lookForGames();
    },
    layout: () => ({ wrist: settingsPlace() }),
    notes: () => ({ problem: page.link().bridgeConfig?.problem ?? '', note: page.link().settingNote }),
    services: () => ({ list: serviceCatalog(page.link().bridgeConfig), friend: services.friend?.name ?? null }),
    setup: {
      view: () => setupView({ ...page.setup.facts(), services: serviceCatalog(page.link().bridgeConfig) }),
      act: (act) => page.setup.act(act),
      read: (url) => page.setup.read(url),
    },
  });
  const changed = (): void => {
    door.touch();
    page.changed();
  };

  return {
    registry,
    agents: createAgentSettings(registry, page.ask),
    /** What the wrist menu has of the settings. `settings`: every one, where the player has them in that one place; `own`: the menu they made. */
    menu(): Pick<MenuState, 'quick' | 'settings' | 'own'> {
      const wrist = settingsPlace();
      const now = performance.now();
      return { quick: quickSettings(registry, { wrist }), settings: wrist === 'all' ? door.wrist.model(now) : null, own: door.own(now) };
    },
    inWrist: () => settingsPlace() === 'all',
    door,
    /** The menu editor as a panel in the room; null for another view, or while it has not been opened. */
    panelSource(view: string): PanelSource | null {
      if (view !== EDITOR || !editors) return null;
      const made = editors.createMenuEditor({ settings: door.model, state: page.menuState, changed, close: () => page.screenControls.control(panelScreenId(EDITOR), 'close') });
      editor = made;
      made.open(start);
      return {
        ...made.source,
        dispose() {
          made.source.dispose();
          if (editor === made) editor = null;
        },
      };
    },
    /** What the gizmo of a screen offers: this PC's sound, or for the whole menu, pulled off the wrist, how it is arranged. */
    screenOptions(id: string): readonly ThingOption[] {
      if (id === panelScreenId('menu')) return menuOptions({ edit: (profile) => edit({ edit: profile }), changed });
      return id.startsWith(panelScreenId('')) ? [] : soundSwitch(sharing.sound);
    },
    /** The field of the editor that is typed into. */
    editorTyping: () => editor?.typing() ?? null,
    blur(): void {
      door.blur();
      editor?.blur();
    },
  };
}
