/**
 * What the page's own host told of: conversations of no persona, which become instances of "Helper", and
 * instances that were in the room when the page was left, which come back.
 */
import type { PageMessage, Persona } from '../world/linkFrames.ts';
import type { AdoptFrame, PersonaV2, StartWish } from './instances.ts';
import type { PersonaStore } from './store.ts';
import type { PanelModel } from './view.ts';

export function createTakeUp(deps: {
  model: PanelModel;
  store: PersonaStore;
  save: (persona: PersonaV2) => void;
  forBridge: (persona: PersonaV2) => Persona;
  sendBridge: (frame: PageMessage) => boolean;
  start: (persona: Persona, wish: StartWish) => void;
}) {
  const { model, store, save } = deps;
  /** The instances asked to come back, each with whether what it runs on was on offer then. */
  const restored = new Map<string, boolean>();
  const adopted = new Set<string>();
  let plain: readonly string[] = [];
  const takeUp = (): void => {
    // The host tells of them while the link is still coming up, when nothing can be sent to it. Asked then,
    // they would count as taken up and never come back; it tells again once the link is there.
    if (!model.bridge) return;
    for (const offer of plain) {
      if (adopted.has(offer) || !model.me || !model.mine?.agents.some((o) => o.id === offer)) continue;
      const id = `helper-${offer.toLowerCase().replace(/[^a-z0-9_-]/g, '')}`.slice(0, 24);
      let helper = store.get(id) as PersonaV2 | null;
      if (!helper) {
        if (store.full()) continue;
        save({ id, rev: 0, name: 'Helper', instructions: '', agent: { owner: model.me, offer }, room_tools: model.mine.room_tools.map((g) => g.id), mcp: [] });
        helper = store.get(id) as PersonaV2 | null;
      }
      if (!helper) continue;
      adopted.add(offer);
      const frame: AdoptFrame = { type: 'persona.adopt', persona: deps.forBridge(helper) as PersonaV2 };
      deps.sendBridge(frame as unknown as PageMessage);
    }
    // In the order they were made, not the last changed first: what stands longest stays so (keys end in a number).
    const made = (instance: string): number => Number(instance.replace(/\D/g, '')) || 0;
    for (const x of [...(model.putAway ?? [])].sort((a, b) => made(a.instance) - made(b.instance))) {
      // A further bridge's agents are on offer only once it is reached, which may be after the first ask. That
      // one was refused then, so it is asked once more when the offer is there.
      const { offer, model: wanted } = x.persona.agent;
      const offered = model.mine?.agents.some((o) => o.id === offer && (wanted === undefined || o.models.includes(wanted))) ?? false;
      const askedWith = restored.get(x.instance);
      if (!x.live || askedWith === true || askedWith === offered) continue;
      restored.set(x.instance, offered);
      // Quietly: a reload is no time for a question or a notice.
      deps.start(x.persona, { instance: x.instance, quiet: true });
    }
  };

  return {
    /** The conversations of no persona, as the host told of them last. */
    told(offers: readonly string[]): void {
      plain = offers;
    },
    run: takeUp,
  };
}
