/**
 * Everything of the config map that is not needed for the page's first download (lazy.ts): the map itself,
 * what the agents and the wrist menu have of it, and the config menu.
 */
import { serviceCatalog } from '../services/catalog.ts';
import { services } from '../services/store.ts';
import { createAgentSettings, type Question } from './agentAccess.ts';
import { createConfigDoor, type ConfigDoorPage } from './configDoor.ts';
import { menuLayout } from './menuLayout.ts';
import { createPageSettings, type PageAccess } from './pageSettings.ts';
import { quickSettings } from './quick.ts';

export type SettingsPage = PageAccess & {
  stage: ConfigDoorPage['stage'];
  /** Asks the player whether an agent may (approval/settingQuestion.ts). */
  ask: (question: Question) => Promise<boolean>;
  /** A setting changed, or the map has arrived. */
  changed: () => void;
};

export function makeSettings(page: SettingsPage) {
  const registry = createPageSettings(page, page.changed);
  const door = createConfigDoor({
    stage: page.stage,
    registry,
    shown: (sections) => {
      if (sections.includes('games')) page.lookForGames();
    },
    layout: menuLayout,
    notes: () => ({ problem: page.link().bridgeConfig?.problem ?? '', note: page.link().settingNote }),
    services: () => ({ list: serviceCatalog(page.link().bridgeConfig), friend: services.friend?.name ?? null }),
  });
  return {
    registry,
    agents: createAgentSettings(registry, page.ask),
    quick: () => quickSettings(registry, menuLayout()),
    /** Every setting for the wrist menu, where the player has them in that one place; else null. */
    wrist: () => (menuLayout().wrist === 'all' ? door.wrist.model(performance.now()) : null),
    door,
  };
}
