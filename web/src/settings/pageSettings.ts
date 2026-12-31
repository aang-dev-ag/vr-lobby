/** The config map of this page: every section, over what main.ts has. */
import { createRegistry, type Registry } from './registry.ts';
import { agentSettings, type AgentsAccess } from './sections/agents.ts';
import { bridgeSettings } from './sections/bridge.ts';
import { comfortSettings, type ComfortAccess } from './sections/comfort.ts';
import { displaySettings, type DisplayAccess } from './sections/display.ts';
import { pcSettings, type PcAccess } from './sections/pc.ts';
import { serviceSettings } from './sections/services.ts';
import { serviceCatalog } from '../services/catalog.ts';
import { screenSettings, type ScreensAccess } from './sections/screens.ts';
import { soundSettings, type SoundAccess } from './sections/sound.ts';
import { togetherSettings, type TogetherAccess } from './sections/together.ts';

export type PageAccess = TogetherAccess &
  SoundAccess &
  ScreensAccess &
  AgentsAccess &
  PcAccess & { comfort: ComfortAccess; display: DisplayAccess };

export function createPageSettings(page: PageAccess, changed?: () => void): Registry {
  return createRegistry(
    [
      () => togetherSettings(page),
      () => screenSettings(page),
      () => serviceSettings(serviceCatalog(page.link().bridgeConfig), () => page.link()),
      () => soundSettings(page.comfort, page),
      () => comfortSettings(page.comfort, () => page.el('btn-recenter').click()),
      () => displaySettings(page.display),
      () => agentSettings(page),
      () => bridgeSettings(() => page.link()),
      () => pcSettings(page),
    ],
    changed,
  );
}
