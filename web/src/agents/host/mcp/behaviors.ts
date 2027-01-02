/**
 * Behaviors: rule scripts kept by name, so that an agent loads "follow" or "keeper" instead of writing
 * it again. Those an agent saves are in IndexedDB (the `behaviors` store), and one of those takes the
 * place of a built-in one of the same name. After both come those of the games in this player's games folder,
 * and then the friend's.
 */
import { RULES_MAX_VAR_CHARS } from '../../../world/rules/types.ts';
import type { FriendAnswer, FriendBehavior, FriendBehaviors } from '../../friendBehaviorTypes.ts';
import type { FolderBehavior, GamesFolder } from '../../../world/gamesFolderTypes.ts';
import { WORLD_ID_PATTERN, WorldError } from '../../../world/types.ts';
import type { MinimalStorage, StoredBehavior } from '../../../minimalBridge/contracts.ts';
import { BUILT_IN_BEHAVIORS } from './builtInBehaviors.ts';
import { MAX_ABOUT_CHARS, MAX_BEHAVIORS, MAX_BEHAVIOR_VARS, MAX_SCRIPT_CHARS } from './limits.ts';
import { withCurrentTools } from './oldNames.ts';
import { isObject } from '../../../shared/json.ts';

export type BehaviorGames = Pick<GamesFolder, 'behaviors' | 'behavior'>;

export type BehaviorVars = Record<string, number | string | boolean>;

export interface BehaviorInfo {
  name: string;
  about: string;
  vars: BehaviorVars;
  built_in: boolean;
  /** The title of the game in the games folder it comes with. */
  game?: string;
  /** Saved on the friend's computer. */
  friend?: true;
}

export type Behavior = BehaviorInfo & { script: string };

/** As it is kept: the variables go with it. */
type Kept = StoredBehavior & { vars?: BehaviorVars };

export interface BehaviorStore {
  /** Every one, without its script; of those with the same name, the one that `get` gives. */
  list(): Promise<BehaviorInfo[]>;
  /** The player's own, else the built-in one, else that of a game in the games folder, else the friend's. */
  get(name: string): Promise<Behavior>;
  save(name: string, about: string, script: string, vars?: unknown): Promise<BehaviorInfo>;
  remove(name: string): Promise<{ removed: string; built_in_again: boolean }>;
}

const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

function checkName(name: unknown): string {
  if (typeof name !== 'string' || !WORLD_ID_PATTERN.test(name)) {
    throw new WorldError('invalid', "a behavior's name is lower-case letters, digits, - and _, at most 48");
  }
  return name;
}

function checkVars(vars: unknown): BehaviorVars {
  if (!isObject(vars)) throw new WorldError('invalid', 'vars has to be an object of names and first values');
  const entries = Object.entries(vars);
  if (entries.length > MAX_BEHAVIOR_VARS) throw new WorldError('invalid', `a behavior takes at most ${MAX_BEHAVIOR_VARS} variables`);
  for (const [name, value] of entries) {
    if (!VAR_NAME.test(name)) {
      throw new WorldError('invalid', `"${name}" is not a name for a variable: letters, digits and _, starting with a letter`);
    }
    const simple =
      typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= RULES_MAX_VAR_CHARS);
    if (!simple) {
      throw new WorldError('invalid', `the variable "${name}" has to be a number, true/false or text of at most ${RULES_MAX_VAR_CHARS} characters`);
    }
  }
  return Object.fromEntries(entries) as BehaviorVars;
}

function checkAbout(about: unknown): string {
  if (typeof about !== 'string' || !about.trim() || about.length > MAX_ABOUT_CHARS || /[\r\n]/.test(about)) {
    throw new WorldError('invalid', `about has to be one line of at most ${MAX_ABOUT_CHARS} characters: what the behavior does and what its variables mean`);
  }
  return about.trim();
}

function checkScript(script: unknown): string {
  if (typeof script !== 'string' || !script.trim()) throw new WorldError('invalid', 'a behavior needs a script');
  if (script.length > MAX_SCRIPT_CHARS) throw new WorldError('limit', `a behavior's script is at most ${MAX_SCRIPT_CHARS} characters`);
  return script;
}

/** A clean copy of what is to be saved, or came from the friend; throws a `WorldError`. The script is checked where the key is there. */
export function checkBehavior(given: { name: unknown; about: unknown; vars?: unknown; script?: unknown }): FriendBehavior {
  return {
    name: checkName(given.name),
    about: checkAbout(given.about),
    vars: given.vars === undefined ? {} : checkVars(given.vars),
    ...('script' in given ? { script: checkScript(given.script) } : {}),
  };
}

const builtIn = (name: string): Behavior | null =>
  Object.hasOwn(BUILT_IN_BEHAVIORS, name)
    ? { name, ...BUILT_IN_BEHAVIORS[name], vars: { ...BUILT_IN_BEHAVIORS[name].vars }, built_in: true }
    : null;

const saved = (kept: Kept): Behavior => ({
  name: kept.name,
  about: withCurrentTools(kept.description ?? ''),
  vars: { ...kept.vars },
  built_in: false,
  script: kept.script,
});

const info = ({ name, about, vars, built_in }: Behavior): BehaviorInfo => ({ name, about, vars, built_in });

const fromGame = ({ name, about, vars, game }: FolderBehavior): BehaviorInfo => ({ name, about, vars, built_in: false, game });

/** What was saved here, for the friend's page: the one of that name with its script, or all without. */
export async function savedBehaviors(storage: MinimalStorage, name?: string): Promise<FriendBehavior[]> {
  if (name === undefined) return (await storage.list('behaviors')).map(saved).map(({ name: own, about, vars }) => ({ name: own, about, vars }));
  const kept = await storage.get('behaviors', name);
  if (!kept) return [];
  const { about, vars, script } = saved(kept);
  return [{ name, about, vars, script }];
}

/** What the games folder has for the friend's page, in the same way. */
export async function gameBehaviors(games: BehaviorGames, name?: string): Promise<FriendBehavior[]> {
  if (name === undefined) return (await games.behaviors()).map(({ name: own, about, vars }) => ({ name: own, about, vars }));
  const found = await games.behavior(name);
  if (!found) return [];
  const { about, vars, script } = found;
  return [{ name, about, vars, script }];
}

const missing = (name: string, friend: FriendAnswer['state']): WorldError => {
  const where = {
    absent: '',
    answered: ', and the friend has none of that name either',
    silent: " here, and the friend's page did not answer when it was asked",
  }[friend];
  return new WorldError('not_found', `there is no behavior "${name}"${where}. behavior_list says which there are`);
};

export function createBehaviorStore(
  storage: MinimalStorage,
  now: () => number = Date.now,
  friend?: FriendBehaviors,
  games?: BehaviorGames,
): BehaviorStore {
  const askFriend = (name?: string): Promise<FriendAnswer> => friend?.ask(name) ?? Promise.resolve({ state: 'absent', behaviors: [] });

  /** One save at a time, so that two cannot both take the last place. */
  let saving: Promise<unknown> = Promise.resolve();

  const read = async (name: string): Promise<Behavior | null> => {
    const kept = await storage.get('behaviors', name);
    return kept ? saved(kept) : builtIn(name);
  };

  const keep = async (kept: Kept): Promise<void> => {
    const all = await storage.list('behaviors');
    if (all.length >= MAX_BEHAVIORS && !all.some((b) => b.name === kept.name)) {
      throw new WorldError('limit', `at most ${MAX_BEHAVIORS} behaviors are kept: remove one with behavior_remove`);
    }
    await storage.put('behaviors', kept.name, kept);
  };

  return {
    async list() {
      const [kepts, theirs, played] = await Promise.all([storage.list('behaviors'), askFriend(), games?.behaviors() ?? []]);
      const byName = new Map<string, BehaviorInfo>();
      for (const { name, about, vars } of theirs.behaviors) byName.set(name, { name, about, vars, built_in: false, friend: true });
      for (const one of played) byName.set(one.name, fromGame(one));
      for (const name of Object.keys(BUILT_IN_BEHAVIORS)) byName.set(name, info(builtIn(name)!));
      for (const kept of kepts) byName.set(kept.name, info(saved(kept)));
      return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
    },
    async get(name) {
      const found = await read(checkName(name));
      if (found) return found;
      const played = await games?.behavior(name);
      if (played) return { ...fromGame(played), script: played.script };
      const { state, behaviors } = await askFriend(name);
      const theirs = behaviors[0];
      if (theirs?.script === undefined) throw missing(name, state);
      return { ...theirs, script: theirs.script, built_in: false, friend: true };
    },
    async save(name, about, script, vars) {
      const checked = checkBehavior({ name, about, script, vars });
      const kept: Kept = { name, description: checked.about, script, vars: checked.vars, updated_ms: now() };
      const run = saving.then(() => keep(kept));
      saving = run.catch(() => undefined);
      await run;
      return info(saved(kept));
    },
    async remove(name) {
      checkName(name);
      if (!(await storage.get('behaviors', name))) {
        if (builtIn(name)) {
          throw new WorldError('invalid', `"${name}" comes with the lobby and cannot be removed. Save one of that name to use yours instead`);
        }
        const game = (await games?.behaviors())?.find((b) => b.name === name)?.game;
        if (game !== undefined) {
          throw new WorldError('invalid', `"${name}" comes with the game "${game}", which is files in the games folder on your player's computer: it is not removed from here. Save one of that name to use yours instead`);
        }
        throw new WorldError('not_found', `there is no saved behavior "${name}"`);
      }
      await storage.delete('behaviors', name);
      return { removed: name, built_in_again: builtIn(name) !== null };
    },
  };
}
