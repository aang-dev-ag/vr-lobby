/** The wrist menu as the page fills it in, and its panels that were pulled off and stand in the room. */
import type { Vector3 } from 'three';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { LocalScreens } from '../screen/localScreens.ts';
import { facing as facingHead } from '../screen/layout.ts';
import { createPinnedPanels, panelWidth, type PanelSource } from '../screen/pinnedPanels.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { createMenuSyncGate } from '../ui/flatHudGate.ts';
import { menuPanel, migratePinnedViews, pressMenu, type MenuActions } from '../xr/menu/wiring.ts';
import type { MenuState, MenuTarget } from '../xr/wristMenu.ts';
import type { Session } from './feature.ts';

/** The panels that stood in the room (screen/pinnedPanels.ts). */
const PINNED_KEY = 'vr-lobby.pinnedPanels';

export interface WristPanelsDeps {
  session: Session;
  stage: () => LobbyScene;
  screens: LocalScreens;
  /** What each press does, but for pulling a panel off. */
  actions: () => Omit<MenuActions, 'pull'>;
  /** What the menu shows now. */
  state: () => MenuState;
  /** A panel that is not one of the menu's own. */
  source: (view: string) => PanelSource | null;
  /** The list of what stands in the room changed. */
  changed: () => void;
  say: (text: string) => void;
}

export function createWristPanels(deps: WristPanelsDeps) {
  const gate = createMenuSyncGate();
  let state: MenuState | null = null;
  let actions: MenuActions | null = null;

  const press = (target: MenuTarget): void => {
    gate.poke();
    actions ??= { ...deps.actions(), pull: (view) => void pull(view, deps.stage().wristMenuPoint()) };
    pressMenu(target, actions);
  };

  const pinned = createPinnedPanels({
    screens: deps.screens,
    changed: deps.changed,
    source: (view) => deps.source(view) ?? menuPanel(view, { state: () => state, press }),
    needsKeepalive: (id) => deps.session.connected && deps.screens.prefs(id).shared,
    read: () => migratePinnedViews(readStored(PINNED_KEY)),
    store: (value) => writeStored(PINNED_KEY, value),
  });

  /** Stands `view` at `at`, facing the player, for the press that pulled it to carry. */
  function pull(view: string, at: Vector3 | null): boolean {
    if (!at) return false;
    const stage = deps.stage();
    const pos = at.toArray();
    // Upright, as a screen that is moved stays; its menu can tilt it.
    const { yaw } = facingHead(pos, stage.getListenerPose().pos.toArray());
    const id = pinned.pin(view, { pos, yaw, pitch: 0, size: panelWidth(view) });
    if (id) stage.pullScreen(id);
    else deps.say('No room for another panel: close a screen first');
    return id !== null;
  }

  function sync(): void {
    state = deps.state();
    deps.stage().setWristMenuState(state);
  }

  return {
    pinned,
    press,
    pull,
    get state() {
      return state;
    },
    /** Something it shows has changed. */
    poke: (): void => gate.poke(),
    sync,
    /** Each frame. A panel pulled into the room shows the same, whether or not the menu is open. */
    update(nowMs: number): void {
      if (gate.due(nowMs, deps.stage().wristMenuSide, pinned.any)) sync();
    },
  };
}
