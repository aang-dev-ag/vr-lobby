/** What the screens that show how a persona is set up and what it did read from the page's own host. */
import { agentSetup } from './agentSetup.ts';
import type { PersonaStore } from './store.ts';
import type { PanelModel } from './view.ts';

/** How far back a filtered log looks. */
const MAX_ACTIVITY_READ = 1000;

export function createInspection(deps: { model: PanelModel; store: PersonaStore; render: () => void; now: () => number }) {
  const { model, store, render } = deps;

  /** How the persona on screen is set up, where the page hosts its agent itself. */
  const inspected = (): PanelModel['inspection'] => {
    const at = model.screen;
    if (at.at !== 'inspect') return null;
    const persona = store.get(at.id);
    return persona ? (agentSetup()?.inspect(persona, at.convo) ?? null) : null;
  };
  /** Reads what the screen shows that is not in memory, and then draws it again. */
  let readings = 0;
  let unheard: (() => void) | null = null;
  const read = (): void => {
    const setup = agentSetup();
    const at = model.screen;
    unheard?.();
    unheard = null;
    if (!setup || (at.at !== 'inspect' && at.at !== 'activity')) return;
    const reading = ++readings;
    const current = (): boolean => reading === readings && model.screen === at;
    if (at.at === 'inspect') {
      void setup.load().then(() => {
        if (current()) render();
      });
      return;
    }
    const fetch = (): void => {
      // One more than shown, to know whether there are older ones; of every kind, as a chip picks of them.
      const limit = at.show === 'all' ? at.limit + 1 : MAX_ACTIVITY_READ;
      void setup.activity(limit).then((lines) => {
        if (!current()) return;
        model.activity = lines;
        model.activityMore = at.show === 'all' && lines.length > at.limit;
        model.wire = [...setup.wire()];
        render();
      });
    };
    unheard = setup.onActivity(() => {
      activityDue = true;
    });
    refetch = fetch;
    fetch();
  };
  let refetch: () => void = () => {};
  let activityDue = false;
  let fetchedAt = 0;

  return {
    inspected,
    read,
    update(): void {
      // What is done shows in the log as it happens, a few times a second at most.
      if (activityDue && model.screen.at === 'activity' && deps.now() - fetchedAt > 500) {
        activityDue = false;
        fetchedAt = deps.now();
        refetch();
      }
    },
    stop(): void {
      unheard?.();
    },
  };
}
