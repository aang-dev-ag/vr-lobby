/**
 * The owner's yes for one agent to move the body of another (docs/AGENT-LAYERS.md §5): it keeps agents out
 * of each other's way, and what either player or a script of the friend's does needs none. Its own body and spare
 * puppets need none either; the caller finds that out. The question is its own: the agent's permission mode, which
 * is about the agent program's questions, has no part in it.
 */
import type { Prompt } from '../../world/linkFrames.ts';
import type { MoveQuestion } from '../../persona/instances.ts';
import type { OpCaller } from '../../world/agentBodies.ts';
import { HOSTED_AGENT_ID, type AgentRef } from '../../world/agentChat.ts';

/** Who wants to move it. "Always" covers every instance of this persona, in this version. */
export interface Mover {
  /** The persona's id, `plain:<agent>` for an agent's own, `guest:<id>` for one that connected by itself. */
  id: string;
  /** The persona as it is: a changed one is asked about again. */
  version: string;
  rev: number;
  /** What the persona is called, and the one of it that asks. */
  persona: string;
  name: string;
  /** A guest's "always" lasts only while the page does. */
  guest: boolean;
}

/**
 * Who the gate asks about for a caller: the instance behind a conversation of an agent the page hosts, or an
 * agent that connected by itself. Null where there is nobody to ask for.
 */
export function moverOf({ by, convo }: OpCaller, instanceOf: (convo: string) => Omit<Mover, 'guest'> | null, agents: readonly AgentRef[]): Mover | null {
  if (convo !== undefined) {
    const instance = instanceOf(convo);
    return instance ? { ...instance, guest: false } : null;
  }
  const agent = by === HOSTED_AGENT_ID ? undefined : agents.find((a) => a.id === by);
  return agent ? { id: `guest:${agent.id}`, version: '', rev: 0, persona: agent.name, name: agent.name, guest: true } : null;
}

export interface MoveTarget {
  id: string;
  name: string;
}

export interface MoveGateDeps {
  /** Whether the owner said "always". */
  always: (who: Mover) => boolean;
  remember: (who: Mover) => Promise<void>;
  /** Puts the question; no press in time is a no. */
  ask: (prompt: Prompt & MoveQuestion) => Promise<{ allow: boolean; session: boolean }>;
  now?: () => number;
}

export interface MoveGate {
  /** Asks if need be, and resolves with the answer. For a tool call, which can wait. */
  wait(who: Mover, target: MoveTarget): Promise<boolean>;
  /** The answer as it is now; asks if need be. For a script, which cannot wait and tries again. */
  now(who: Mover, target: MoveTarget): boolean;
}

/** So long after a no the question is not put again. */
export const REFUSED_MS = 60_000;
/** So long a yes for one move waits for the script to try again. */
export const ONCE_MS = 60_000;

export function createMoveGate({ always, remember, ask, now = () => Date.now() }: MoveGateDeps): MoveGate {
  const asking = new Map<string, Promise<boolean>>();
  const refused = new Map<string, number>();
  const once = new Map<string, number>();
  const keyOf = (who: Mover, target: MoveTarget): string => JSON.stringify([who.id, who.version, who.name, target.id]);

  const question = (who: Mover, target: MoveTarget): Promise<boolean> => {
    const key = keyOf(who, target);
    const there = asking.get(key);
    if (there) return there;
    if (now() - (refused.get(key) ?? -REFUSED_MS) < REFUSED_MS) return Promise.resolve(false);
    const asked = ask({
      id: 0,
      kind: 'call',
      title: `Let "${who.name}" move "${target.name}"?`,
      lines: [
        `"${target.name}" is the body of another agent.`,
        who.guest ? 'Always: while it stays connected.' : `Always: for every "${who.persona}", until you revoke it, or change the persona.`,
      ],
      detail: '',
      warnings: [],
      moves: who.guest ? 'guest' : 'persona',
    })
      .then(async ({ allow, session }) => {
        if (!allow) refused.set(key, now());
        else if (!session) await remember(who);
        return allow;
      })
      // Too many questions at once: not asked, so not refused either.
      .catch(() => false)
      .finally(() => asking.delete(key));
    asking.set(key, asked);
    return asked;
  };

  return {
    wait: (who, target) => (always(who) ? Promise.resolve(true) : question(who, target)),
    now(who, target) {
      if (always(who)) return true;
      const key = keyOf(who, target);
      const until = once.get(key);
      once.delete(key);
      if (until !== undefined && now() < until) return true;
      if (!asking.has(key)) {
        void question(who, target).then((allow) => {
          if (allow && !always(who)) once.set(key, now() + ONCE_MS);
        });
      }
      return false;
    },
  };
}
