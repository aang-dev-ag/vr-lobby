/**
 * The page's door to the behaviors kept on the friend's computer, and to its own for the friend's page
 * (protocol/world.md §8). What asks and answers is loaded with the first question: few rooms need it, and
 * the behaviors are kept by code that is not in the main bundle.
 */
import type { FriendBehaviors, FriendBehaviorsOptions } from './friendBehaviorTypes.ts';

export interface FriendBehaviorsDoor extends FriendBehaviors {
  /** A message of the friend's page. False if it is none of these. */
  handleMessage(message: unknown): boolean;
}

export function createFriendBehaviors(options: FriendBehaviorsOptions): FriendBehaviorsDoor {
  const load = async () => (await import('../minimalBridge/mcp/behaviorExchange.ts')).createBehaviorExchange(options);
  let loading: ReturnType<typeof load> | undefined;
  const exchange = () =>
    (loading ??= load().catch((error: unknown) => {
      // Tried again with the next question.
      loading = undefined;
      throw error;
    }));
  return {
    ask: (name) => exchange().then((e) => e.ask(name), () => ({ state: 'silent', behaviors: [] })),
    handleMessage(message) {
      if (!String((message as { type?: unknown } | null)?.type).startsWith('world_behaviors')) return false;
      exchange().then((e) => e.receive(message), console.warn);
      return true;
    },
  };
}
