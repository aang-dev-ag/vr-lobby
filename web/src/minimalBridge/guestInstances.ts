/**
 * What the other player does with their own instances on this computer (personas.ts). Only those that
 * were started at their asking are theirs, and what starts one is the same question as any other start.
 */
import type { GuestFrame, HistoryMessage } from '../persona/guestInstances.ts';
import { type GuestLine, type GuestState, MAX_GUEST_LINE, MAX_GUEST_LINES, type Persona } from '../persona/messages.ts';
import type { PutAway, StartWish } from '../persona/instances.ts';
import type { ServiceStore } from '../services/store.ts';
import type { Person } from '../world/linkFrames.ts';

/** What of the stage (personas.ts, `PersonaStage`) is used here. */
export interface GuestStage {
  forget?(convo?: string): void;
  putAway?(): PutAway[];
  history?(convo: string): GuestLine[];
  state?(convo: string): GuestState | undefined;
}

export interface GuestDeps {
  shares: ServiceStore;
  stage: GuestStage | undefined;
  friend: () => Person | null;
  /** Asks for a start on the friend's behalf. */
  ask: (persona: Persona, wish: StartWish) => Promise<void>;
  /** Takes the instance out of the room. */
  takeOff: (convo: string) => void;
  tellState: () => void;
  emit: (message: HistoryMessage) => void;
}

export function createGuestInstances({ shares, stage, friend, ask, takeOff, tellState, emit }: GuestDeps) {
  /** The friend whose instance this is, while they are here. */
  const of = (convo: string | undefined): string | undefined => {
    const key = friend()?.key;
    return key !== undefined && convo !== undefined && shares.servedFor(convo) === key ? key : undefined;
  };
  return {
    of,
    async handle({ op, persona, instance }: GuestFrame): Promise<void> {
      if (!friend()) return;
      if (op === 'add') return persona && ask(persona, { fresh: true });
      if (instance === undefined || of(instance) === undefined) return;
      if (op === 'back') {
        const away = stage?.putAway?.().find((p) => p.instance === instance);
        return away && ask(away.persona, { instance });
      }
      if (op === 'read') {
        const state = stage?.state?.(instance);
        const lines = (stage?.history?.(instance) ?? []).slice(-MAX_GUEST_LINES).map((l) => ({ from: l.from, text: l.text.slice(0, MAX_GUEST_LINE) }));
        return emit({ type: 'persona.history', convo: instance, lines, ...(state ? { state } : {}) });
      }
      if (op === 'delete') {
        stage?.forget?.(instance);
        shares.serve(instance, null);
      }
      takeOff(instance);
      tellState();
    },
  };
}
