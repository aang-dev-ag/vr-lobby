/**
 * Behaviors: rule scripts kept by name, so that an agent loads "follow" or "keeper" instead of writing
 * it again. Those an agent saves are in IndexedDB (the `behaviors` store), and one of those takes the
 * place of a built-in one of the same name.
 */
import { RULES_MAX_VAR_CHARS } from '../../world/rules/types.ts';
import { WORLD_ID_PATTERN, WorldError } from '../../world/types.ts';
import type { MinimalStorage, StoredBehavior } from '../contracts.ts';
import { BUILT_IN_BEHAVIORS } from './builtInBehaviors.ts';
import { MAX_ABOUT_CHARS, MAX_BEHAVIORS, MAX_BEHAVIOR_VARS, MAX_SCRIPT_CHARS } from './limits.ts';
import { isObject } from './text.ts';

export type BehaviorVars = Record<string, number | string | boolean>;

export interface BehaviorInfo {
  name: string;
  about: string;
  vars: BehaviorVars;
  built_in: boolean;
}

export type Behavior = BehaviorInfo & { script: string };

/** As it is kept: the variables go with it. */
type Kept = StoredBehavior & { vars?: BehaviorVars };

export interface BehaviorStore {
  /** Every one, without its script. */
  list(): Promise<BehaviorInfo[]>;
  get(name: string): Promise<Behavior>;
  save(name: string, about: string, script: string, vars?: unknown): Promise<BehaviorInfo>;
  remove(name: string): Promise<{ removed: string; built_in_again: boolean }>;
}

const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

function checkName(name: string): string {
  if (!WORLD_ID_PATTERN.test(name)) {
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

const builtIn = (name: string): Behavior | null =>
  Object.hasOwn(BUILT_IN_BEHAVIORS, name)
    ? { name, ...BUILT_IN_BEHAVIORS[name], vars: { ...BUILT_IN_BEHAVIORS[name].vars }, built_in: true }
    : null;

const saved = (kept: Kept): Behavior => ({
  name: kept.name,
  about: kept.description ?? '',
  vars: { ...kept.vars },
  built_in: false,
  script: kept.script,
});

const info = ({ name, about, vars, built_in }: Behavior): BehaviorInfo => ({ name, about, vars, built_in });

export function createBehaviorStore(storage: MinimalStorage, now: () => number = Date.now): BehaviorStore {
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
      const byName = new Map<string, Behavior>();
      for (const name of Object.keys(BUILT_IN_BEHAVIORS)) byName.set(name, builtIn(name)!);
      for (const kept of await storage.list('behaviors')) byName.set(kept.name, saved(kept));
      return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1)).map(info);
    },
    async get(name) {
      const found = await read(checkName(name));
      if (!found) throw new WorldError('not_found', `there is no behavior "${name}". behavior_list says which there are`);
      return found;
    },
    async save(name, about, script, vars) {
      checkName(name);
      const line = about.trim();
      if (!line || about.length > MAX_ABOUT_CHARS || /[\r\n]/.test(about)) {
        throw new WorldError('invalid', `about has to be one line of at most ${MAX_ABOUT_CHARS} characters: what the behavior does and what its variables mean`);
      }
      if (!script.trim()) throw new WorldError('invalid', 'a behavior needs a script');
      if (script.length > MAX_SCRIPT_CHARS) throw new WorldError('limit', `a behavior's script is at most ${MAX_SCRIPT_CHARS} characters`);
      const kept: Kept = { name, description: line, script, vars: vars === undefined ? {} : checkVars(vars), updated_ms: now() };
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
        throw new WorldError('not_found', `there is no saved behavior "${name}"`);
      }
      await storage.delete('behaviors', name);
      return { removed: name, built_in_again: builtIn(name) !== null };
    },
  };
}
