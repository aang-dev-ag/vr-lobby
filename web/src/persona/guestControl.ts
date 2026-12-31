/**
 * The page's part in instances that run on the other player's computer at one's asking (guestInstances.ts):
 * on the computer that runs them it passes their wishes to the own host and tells them what came of it, on
 * the other side it asks and keeps what was told.
 */
import { readGuestChat, readGuestInstances, type GuestFrame, type GuestInstance, type GuestOp, type HistoryMessage } from './guestInstances.ts';
import type { PersonaV2 } from './instances.ts';
import type { PeerMessage } from './types.ts';
import { readPersona } from './types.ts';
import type { PanelModel } from './view/model.ts';

const POLL_MS = 1500;

export interface GuestControlDeps {
  model: PanelModel;
  send: (message: PeerMessage) => void;
  /** For a conversation, which is large. */
  sendLarge: (message: PeerMessage) => Promise<void> | undefined;
  toHost: (frame: GuestFrame) => void;
  /** The persona another page named is kept, so that the own host can ask about it. */
  keep: (persona: PersonaV2) => void;
  forHost: (persona: PersonaV2) => PersonaV2;
  forPeer: (persona: PersonaV2) => PersonaV2;
  /** Whether the window shows. */
  watching: () => boolean;
  render: () => void;
  now: () => number;
}

export function createGuestControl(deps: GuestControlDeps) {
  const { model } = deps;
  let askedAt = 0;
  let asked = '';

  const read = (): void => {
    const at = model.screen;
    if (at.at !== 'theirs') return;
    askedAt = deps.now();
    asked = at.convo;
    deps.send({ t: 'instance', op: 'read', convo: at.convo });
  };

  return {
    /** What the friend is told is theirs here; undefined where the host knows of no instances. */
    yours(): GuestInstance[] | undefined {
      const key = model.friend?.key;
      if (model.putAway === null || key === undefined) return undefined;
      const theirs = (x: object): boolean => (x as { for?: string }).for === key;
      return [
        ...model.running.flatMap((r) => (r.convo !== undefined && theirs(r) ? [{ id: r.id, convo: r.convo, name: r.name }] : [])),
        ...model.putAway.filter(theirs).map((p) => ({ id: p.persona.id, convo: p.instance, name: p.name, away: true as const })),
      ];
    },

    /** From the friend's page, about an instance of theirs here. */
    wished(message: Extract<PeerMessage, { t: 'instance' }>): void {
      const { op, convo } = message;
      // An older host has no instances, and would not know the frame.
      if (model.putAway === null) return;
      if (op === 'add') {
        const persona = readPersona(message.persona);
        if (!persona) return;
        deps.keep(persona);
        return deps.toHost({ type: 'persona.guest', op, persona: deps.forHost(persona) });
      }
      if ((op === 'back' || op === 'away' || op === 'delete' || op === 'read') && typeof convo === 'string') {
        deps.toHost({ type: 'persona.guest', op, instance: convo.slice(0, 64) });
      }
    },

    /** The own host's answer to a `read`. */
    history({ convo, lines, state }: HistoryMessage): void {
      void deps.sendLarge({ t: 'chat', convo, lines, ...(state ? { state } : {}) })?.catch((err: unknown) => console.warn('[vr-lobby] a conversation did not reach them:', err));
    },

    /** From the page that runs them: what is this player's there, and a conversation that was asked for. */
    listed(yours: unknown): void {
      model.yours = readGuestInstances(yours);
    },
    told(message: Extract<PeerMessage, { t: 'chat' }>): void {
      const chat = readGuestChat(message as unknown as Record<string, unknown>);
      if (!chat || JSON.stringify(chat) === JSON.stringify(model.theirChat)) return;
      model.theirChat = chat;
      deps.render();
    },

    /** A press in the window. */
    press(op: Exclude<GuestOp, 'read'>, of: PersonaV2 | string): void {
      deps.send(typeof of === 'string' ? { t: 'instance', op, convo: of } : { t: 'instance', op, persona: deps.forPeer(of) });
    },

    /** Asks again for the conversation that shows, a little after the last time. */
    update(): void {
      const at = model.screen;
      if (at.at === 'theirs' && model.friend && deps.watching() && (at.convo !== asked || deps.now() - askedAt >= POLL_MS)) read();
    },

    gone(): void {
      model.yours = null;
      model.theirChat = null;
      asked = '';
    },
  };
}
