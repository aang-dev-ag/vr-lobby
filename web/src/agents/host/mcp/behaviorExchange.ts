/**
 * Asks the friend's page for the behaviors saved on their computer, and answers when it asks for those saved
 * here or in the games folder (protocol/world.md §8, "Behaviors of the friend"). It reads the browser's storage itself, so that it
 * answers with no bridge connected. Loaded by agents/friendBehaviors.ts.
 */
import type { FriendAnswer, FriendBehavior, FriendBehaviors, FriendBehaviorsOptions } from '../../friendBehaviorTypes.ts';
import { receiveWorldMessage } from '../../../world/messages.ts';
import { createPartJoiner, splitText } from '../../../world/parts.ts';
import { WorldError, type WorldBehaviorsMessage } from '../../../world/types.ts';
import type { MinimalStorage } from '../../../minimalBridge/contracts.ts';
import { openMinimalStorage } from '../../../minimalBridge/storage.ts';
import { checkBehavior, gameBehaviors, savedBehaviors } from './behaviors.ts';
import { FRIEND_TIMEOUT_MS, MAX_BEHAVIORS } from './limits.ts';
import { isObject } from '../../../shared/json.ts';

type Need = Extract<WorldBehaviorsMessage, { type: 'world_behaviors_need' }>;
type Answer = Extract<WorldBehaviorsMessage, { type: 'world_behaviors' }>;

export interface BehaviorExchange extends FriendBehaviors {
  /** A `world_behaviors…` message of the friend's page. */
  receive(message: unknown): void;
}

interface Question {
  name: string | undefined;
  /** Starts the wait for the friend's page over. */
  wait(): void;
  settle(answer: FriendAnswer): void;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One behavior of an answer, within the limits of a local save; null, with a warning, if it is not. */
function readOne(value: unknown, name: string | undefined): FriendBehavior | null {
  try {
    if (!isObject(value)) throw new WorldError('invalid', 'it is not an object');
    const { name: given, about, script, vars } = value;
    const clean = checkBehavior({ name: given, about, vars, ...(name !== undefined ? { script } : {}) });
    if (name !== undefined && clean.name !== name) throw new WorldError('invalid', 'it is not the one that was asked for');
    return clean;
  } catch (error) {
    console.warn('[vr-lobby] Dropped a behavior of the friend:', reason(error));
    return null;
  }
}

function readAnswer(text: string, name: string | undefined): FriendBehavior[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    console.warn('[vr-lobby] Dropped the friend’s answer about behaviors: its parts do not make JSON');
    return [];
  }
  const given = isObject(value) && Array.isArray(value.behaviors) ? value.behaviors : [];
  return given
    .slice(0, name === undefined ? MAX_BEHAVIORS : 1)
    .map((one) => readOne(one, name))
    .filter((one) => one !== null);
}

export function createBehaviorExchange(
  { connected, send, games }: FriendBehaviorsOptions,
  openStorage: () => Promise<MinimalStorage> = openMinimalStorage,
): BehaviorExchange {
  const questions = new Map<number, Question>();
  const joiner = createPartJoiner(MAX_BEHAVIORS);
  /** Not from 1: an answer to the page before a live update must not be taken for one to this page. */
  let nextReq = 1 + Math.floor(Math.random() * 1e9);
  let storage: Promise<MinimalStorage> | null = null;

  const readSaved = async (name: string | undefined): Promise<FriendBehavior[]> => {
    try {
      storage ??= openStorage();
      return await savedBehaviors(await storage, name);
    } catch (error) {
      // Opened anew for the next question. The friend need not wait for an answer that does not come.
      storage = null;
      console.warn('[vr-lobby] The friend asked for behaviors, which could not be read:', reason(error));
      return [];
    }
  };

  const readGames = async (name: string | undefined): Promise<FriendBehavior[]> => {
    try {
      return games ? await gameBehaviors(games, name) : [];
    } catch (error) {
      console.warn('[vr-lobby] The friend asked for behaviors, and those of the games folder could not be read:', reason(error));
      return [];
    }
  };

  /** What was saved goes before what comes with a game, as it does for this player's own agents. */
  const answerWith = async (name: string | undefined): Promise<FriendBehavior[]> => {
    const saved = await readSaved(name);
    if (name !== undefined && saved.length > 0) return saved;
    const played = (await readGames(name)).filter((one) => !saved.some((s) => s.name === one.name));
    // More than this the friend's page does not take.
    return [...saved, ...played].slice(0, MAX_BEHAVIORS);
  };

  const messagesOf = (req: number, behaviors: FriendBehavior[]): Answer[] =>
    splitText(
      JSON.stringify({ behaviors }),
      (part): Answer => ({ type: 'world_behaviors', req, ...part }),
      (count) => `the answer about behaviors takes ${count} messages`,
    );

  const answer = async ({ req, name }: Need): Promise<void> => {
    const behaviors = await answerWith(name);
    let messages: Answer[];
    try {
      messages = messagesOf(req, behaviors);
    } catch (error) {
      console.warn('[vr-lobby] The friend asked for behaviors, which could not be sent:', reason(error));
      messages = messagesOf(req, []);
    }
    for (const message of messages) send(message);
  };

  const take = ({ req, part, parts, text }: Answer): void => {
    const question = questions.get(req);
    // Too late, or never asked.
    if (!question) return;
    question.wait();
    const whole = joiner.add(String(req), req, { part, parts, text });
    if (whole !== null) question.settle({ state: 'answered', behaviors: readAnswer(whole, question.name) });
  };

  return {
    ask(name) {
      if (!connected()) return Promise.resolve({ state: 'absent', behaviors: [] });
      return new Promise((resolve) => {
        const req = nextReq++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (given: FriendAnswer): void => {
          clearTimeout(timer);
          questions.delete(req);
          joiner.drop(String(req));
          resolve(given);
        };
        const wait = (): void => {
          clearTimeout(timer);
          timer = setTimeout(() => settle({ state: 'silent', behaviors: [] }), FRIEND_TIMEOUT_MS);
        };
        questions.set(req, { name, wait, settle });
        wait();
        send({ type: 'world_behaviors_need', req, ...(name !== undefined ? { name } : {}) });
      });
    },
    receive(message) {
      receiveWorldMessage<WorldBehaviorsMessage>(message, (m) => {
        if (m.type === 'world_behaviors') take(m);
        else void answer(m);
      });
    },
  };
}
