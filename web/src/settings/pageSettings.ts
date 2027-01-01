/** The config map of this page: every section, over what main.ts has. */
import { createRegistry, type Registry } from './registry.ts';
import { avatarSettingsSection, restoreAvatarSettings } from './sections/avatar.ts';
import { bridgeSettings } from './sections/bridge.ts';
import { gameSettings, type GamesAccess } from './sections/games.ts';
import { graphicsSettings, type DisplayAccess } from './sections/graphics.ts';
import { movingSettings, type ComfortAccess } from './sections/moving.ts';
import { networkSettings } from './sections/network.ts';
import { personaSettings, type AgentsAccess } from './sections/personas.ts';
import { roomSettings, type RoomAccess } from './sections/room.ts';
import { serviceSettings } from './sections/services.ts';
import { serviceCatalog } from '../services/catalog.ts';
import { screenSettings, type ScreensAccess } from './sections/screens.ts';
import { setupSettings, type PcAccess } from './sections/setup.ts';
import { soundSettings, type SoundAccess } from './sections/sound.ts';
import { yourMenuSettings } from './sections/yourMenu.ts';

export type PageAccess = RoomAccess &
  GamesAccess &
  SoundAccess &
  ScreensAccess &
  AgentsAccess &
  PcAccess & { comfort: ComfortAccess; display: DisplayAccess };

/** `editMenu`: opens the menu editor. In the order of the tabs; within a tab the groups have their own order (registry.ts `GROUPS`). */
export function createPageSettings(page: PageAccess, editMenu: () => void, changed?: () => void): Registry {
  restoreAvatarSettings();
  const registry: Registry = createRegistry(
    [
      () => soundSettings(page.comfort, page),
      () => screenSettings(page),
      () => personaSettings(page),
      () => gameSettings(page),
      () => movingSettings(page.comfort, () => page.el('btn-recenter').click()),
      () => graphicsSettings(page.display),
      () => roomSettings(page),
      () => yourMenuSettings(editMenu),
      () => avatarSettingsSection(),
      () => setupSettings(page),
      networkSettings,
      () =>
        bridgeSettings(
          () => page.link(),
          // Turning this PC's screen sound on makes this PC the one heard (audio/pcSound.ts).
          (key, value) => {
            if (key === 'video.sound' && value === 'on') page.screenControls.takePcSound();
          },
        ),
      () => serviceSettings(serviceCatalog(page.link().bridgeConfig), () => page.link()),
    ],
    changed,
  );
  return registry;
}
