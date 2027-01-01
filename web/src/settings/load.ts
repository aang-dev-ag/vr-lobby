/**
 * Everything of the config map that is not needed for the page's first download (lazy.ts): the map itself,
 * what the agents and the wrist menu have of it, the config menu, and the way into the menu editor.
 */
import { facing, type Placement } from '../screen/layout.ts';
import { panelScreenId, panelWidth, type PanelSource } from '../screen/pinnedPanels.ts';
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
import { quickSettings } from './quick.ts';

export type SettingsPage = PageAccess & {
  stage: ConfigDoorPage['stage'];
  /** Asks the player whether an agent may (approval/settingQuestion.ts). */
  ask: (question: Question) => Promise<boolean>;
  /** A setting changed, or the map has arrived. */
  changed: () => void;
  /** The panels that stand in the room, for the menu editor to be one of them. */
  panels: () => { pin: (view: string, placement: Placement | null) => string | null };
  /** What the wrist menu is told of the lobby. */
  menuState: () => MenuState | null;
  status: (text: string) => void;
};

/** The menu editor, as screen/pinnedPanels.ts calls a panel. */
const EDITOR = 'menu_editor';
/** It opens this far in front of the player, its middle at the height of their eyes: lower, the desk would be in it. */
const EDITOR_FAR_M = 1;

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
        const ahead = Math.hypot(forward.x, forward.z) || 1;
        const at: Placement['pos'] = [pos.x + (forward.x / ahead) * EDITOR_FAR_M, pos.y, pos.z + (forward.z / ahead) * EDITOR_FAR_M];
        const { yaw } = facing(at, [pos.x, pos.y, pos.z]);
        if (!page.panels().pin(EDITOR, { pos: at, yaw, pitch: 0, size: panelWidth(EDITOR) })) page.status('No room for the menu editor: close a screen first');
      },
      (err: unknown) => console.warn('[vr-lobby] the menu editor is not available:', err),
    );
  };

  const registry = createPageSettings(page, () => edit(null), page.changed);
  const door = createConfigDoor({
    stage: page.stage,
    registry,
    shown: (sections) => {
      if (sections.includes('games')) page.lookForGames();
    },
    layout: () => ({ wrist: settingsPlace() }),
    notes: () => ({ problem: page.link().bridgeConfig?.problem ?? '', note: page.link().settingNote }),
    services: () => ({ list: serviceCatalog(page.link().bridgeConfig), friend: services.friend?.name ?? null }),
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
    /** What the gizmo of the whole menu offers, once it is pulled off the wrist. */
    panelOptions: (id: string): readonly ThingOption[] => (id === panelScreenId('menu') ? menuOptions({ edit: (profile) => edit({ edit: profile }), changed }) : []),
    /** The field of the editor that is typed into. */
    editorTyping: () => editor?.typing() ?? null,
    blur(): void {
      door.blur();
      editor?.blur();
    },
  };
}
