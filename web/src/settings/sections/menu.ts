/** How this player's own menu is arranged (menuLayout.ts, docs/MENU-LAYOUT.md). Theirs alone: the friend has their own. */
import { arrangement, ARRANGEMENTS, layoutDocument, LAYOUT_LIMITS, parseLayout, setArrangement, setLayoutDocument, type ArrangementId } from '../menuLayout.ts';
import type { Setting } from '../registry.ts';

/** What an agent that writes a player's arrangement is told, with the setting. */
const FORMAT =
  'JSON on one line: {"version":1,"wrist":"all"|"quick","home":[keys],"tabs":[{"label":"…","groups":[{"label":"…","keys":[…]}]}]}. ' +
  '"wrist":"all" has every setting in the wrist menu itself, "quick" only those at hand, with all of them in a window. "home" (optional): the keys at hand. ' +
  '"tabs" (optional): the tabs; a key may end in * for all that begin so; what is left out stands under a last tab, More. ' +
  'Setting it arranges the menu by it; empty takes it away.';

export function menuSettings(): Setting[] {
  const at = { section: 'room' as const, group: 'Your menu' };
  return [
    {
      ...at,
      key: 'menu.arrangement',
      label: 'Menu arrangement',
      keywords: 'layout wrist settings window one place together single style arrange organize organise tabs custom my own menus simple',
      help: 'One place: every setting in your wrist menu, and no other window. Yours alone',
      kind: 'choice',
      // Their own only once there is one.
      options: () => ARRANGEMENTS.filter(({ id }) => id !== 'mine' || layoutDocument() !== '').map(({ id, name }) => ({ value: id, name })),
      get: arrangement,
      set: (id) => setArrangement(id as ArrangementId),
    },
    {
      ...at,
      key: 'menu.document',
      label: 'Your own menu arrangement',
      help: FORMAT,
      // Written by the player's agent as they tell it; nobody types JSON in a headset.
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
  ];
}
