/**
 * The player's settings as main.ts has them. The config map (registry.ts) and the menu over it are a chunk of
 * their own, asked for as the page starts: until it is there, which is at once, nothing is listed.
 */
import type * as THREE from 'three';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { PanelSource } from '../screen/pinnedPanels.ts';
import type { ThingOption } from '../ui/thingOption.ts';
import type { MenuState } from '../xr/menu/types.ts';
import type { AgentSettings } from './agentAccess.ts';
import type { SettingsPage } from './load.ts';

export function createSettings(page: SettingsPage) {
  let made: ReturnType<(typeof import('./load.ts'))['makeSettings']> | null = null;
  let disposed = false;
  const ready = import('./load.ts').then((module) => {
    made = module.makeSettings(page);
    if (disposed) made.door.dispose();
    page.changed();
    return made;
  });
  ready.catch((err: unknown) => console.warn('[vr-lobby] the settings are not available:', err));

  const of = (): ScenePanel | null => made?.door.panel ?? null;
  const panel: ScenePanel = {
    intersect: (origin, direction, holding) => of()?.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => of()?.aim(origin, direction) ?? null,
    clearAim: () => of()?.clearAim(),
    press: () => of()?.press() ?? false,
    release: () => of()?.release(),
    scroll: (dy) => of()?.scroll(dy),
  };
  const agents: AgentSettings = {
    list: () => made?.agents.list() ?? [],
    change: (key, value, who) => ready.then((m) => m.agents.change(key, value, who)),
  };

  return {
    agents,
    /** The config menu, to the scene. */
    panel,
    /** What the wrist menu has of them (load.ts `menu`). */
    menu: (): Pick<MenuState, 'quick' | 'settings' | 'own'> => made?.menu() ?? { quick: [] },
    /** The menu editor, for a panel of its own in the room; null for another view. */
    panelSource: (view: string): PanelSource | null => made?.panelSource(view) ?? null,
    /** What the gizmo of one of the player's screens, or of a panel pulled off the wrist, offers of the settings. */
    screenOptions: (id: string): readonly ThingOption[] => made?.screenOptions(id) ?? [],
    /** A press on the wrist menu's Settings page that is the settings' business. */
    wristPress(what: string): void {
      made?.door.wrist.press(what);
    },
    /** `<key>=<value>`, from a press on the wrist menu. */
    change(what: string): void {
      const at = what.indexOf('=');
      made?.door.write(what.slice(0, at), what.slice(at + 1));
    },
    /** Opens or closes the config menu. */
    toggle(): void {
      void ready.then((m) => m.door.toggle());
    },
    /** The field of the menu that is being typed into, for the friend who is shown it. */
    get field() {
      return made?.door.field ?? null;
    },
    /** That field's element, for dictation and the quick keys; null while none is typed into. */
    typing: (): HTMLTextAreaElement | null => made?.door.typing() ?? made?.editorTyping() ?? null,
    /** Leaves that field, keeping what was typed. */
    blur(): void {
      made?.blur();
    },
    /** Opens a tab of the settings, in the wrist menu or in the window, as the player has them. Setup is always the window. */
    open(section: string): void {
      void ready.then((m) => (m.inWrist() && section !== 'setup' ? m.door.wrist.press(`tab:${section}`) : m.door.open(section)));
    },
    /** Opens the config menu with its search field typed into; done when it is. */
    search: (): Promise<void> => ready.then((m) => (m.inWrist() ? m.door.wrist.press('search') : m.door.search())),
    movables: (): Movable[] => made?.door.movables() ?? [],
    groups: (): THREE.Object3D[] => made?.door.groups() ?? [],
    update(head: THREE.Vector3, nowMs: number): void {
      made?.door.update(head, nowMs);
    },
    dispose(): void {
      disposed = true;
      made?.door.dispose();
    },
  };
}
