import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PageError } from './pageLink.js';

/**
 * Behaviors: rule scripts kept by name, so that an agent loads "follow" or "keeper" instead of writing
 * it again (docs/EMBODIED-AGENTS.md §5). A behavior is one file, `<name>.js`: the script, under a
 * header of comment lines that say what it is for and which variables it takes.
 *
 *     // about: A puppet follows a player.
 *     // vars: {"puppet":"","distance":1.2}
 *     world.on('tick', ...)
 *
 * Those that come with the bridge are in `behaviors/` beside `src/`; those an agent saves are in the
 * player's config directory, and one of those takes the place of a built-in one of the same name.
 * A player can read and edit them as files.
 */

export const MAX_BEHAVIORS = 64;
export const MAX_BEHAVIOR_CHARS = 65_536;
export const MAX_ABOUT_CHARS = 300;
export const MAX_BEHAVIOR_VARS = 16;
export const BEHAVIOR_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const BUILT_IN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'behaviors');
const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

/**
 * @typedef {Record<string, string | number | boolean>} BehaviorVars
 * @typedef {{ name: string, about: string, vars: BehaviorVars, built_in: boolean }} BehaviorInfo
 * @typedef {BehaviorInfo & { script: string }} Behavior
 */

/** @param {unknown} vars @returns {BehaviorVars} */
function checkVars(vars) {
  if (vars === undefined) return {};
  if (vars === null || typeof vars !== 'object' || Array.isArray(vars)) throw new PageError('invalid', 'vars has to be an object of names and first values');
  const entries = Object.entries(vars);
  if (entries.length > MAX_BEHAVIOR_VARS) throw new PageError('invalid', `a behavior takes at most ${MAX_BEHAVIOR_VARS} variables`);
  for (const [name, value] of entries) {
    if (!VAR_NAME.test(name)) throw new PageError('invalid', `"${name}" is not a name for a variable: letters, digits and _, starting with a letter`);
    const ok = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 200);
    if (!ok) throw new PageError('invalid', `the variable "${name}" has to be a number, true/false or text of at most 200 characters`);
  }
  return /** @type {BehaviorVars} */ ({ ...vars });
}

/**
 * Takes a behavior's file apart. A file without a header is a script with nothing said about it.
 * @param {string} text
 * @returns {{ about: string, vars: BehaviorVars, script: string }}
 */
export function parseBehavior(text) {
  const lines = text.split('\n');
  let about = '';
  /** @type {BehaviorVars} */
  let vars = {};
  let at = 0;
  for (; at < lines.length; at++) {
    const header = /^\/\/ (about|vars): (.*)$/.exec(lines[at]);
    if (!header) break;
    if (header[1] === 'about') about = header[2].trim().slice(0, MAX_ABOUT_CHARS);
    else {
      try {
        vars = checkVars(JSON.parse(header[2]));
      } catch {
        // Edited by hand into something else: the script still runs, with the variables it is given.
        vars = {};
      }
    }
  }
  return { about, vars, script: lines.slice(at).join('\n') };
}

/** @param {{ about: string, vars: BehaviorVars, script: string }} behavior */
export function formatBehavior({ about, vars, script }) {
  return `// about: ${about}\n// vars: ${JSON.stringify(vars)}\n${script}`;
}

/**
 * @param {object} [opts]
 * @param {string} [opts.dir]  Where saved behaviors are kept. Without it there are only the built-in ones, and none can be saved.
 * @param {string} [opts.builtInDir]
 */
export function createBehaviors({ dir, builtInDir = BUILT_IN_DIR } = {}) {
  /** @param {string} folder @returns {string[]} */
  const namesIn = (folder) => {
    try {
      return readdirSync(folder)
        .filter((file) => file.endsWith('.js') && BEHAVIOR_NAME.test(file.slice(0, -3)))
        .map((file) => file.slice(0, -3));
    } catch {
      return [];
    }
  };
  /** @param {unknown} name @returns {string} */
  const checkName = (name) => {
    if (typeof name !== 'string' || !BEHAVIOR_NAME.test(name)) throw new PageError('invalid', 'a behavior\'s name is lower-case letters, digits, - and _, at most 48');
    return name;
  };
  /** @param {string} name @returns {Behavior | null} */
  const read = (name) => {
    for (const [folder, built_in] of /** @type {Array<[string | undefined, boolean]>} */ ([[dir, false], [builtInDir, true]])) {
      if (!folder) continue;
      try {
        return { name, ...parseBehavior(readFileSync(join(folder, `${name}.js`), 'utf8')), built_in };
      } catch {
        // Not there: the next place.
      }
    }
    return null;
  };

  return {
    /** Every behavior, without its script. @returns {BehaviorInfo[]} */
    list() {
      const names = [...new Set([...(dir ? namesIn(dir) : []), ...namesIn(builtInDir)])].sort();
      return names.flatMap((name) => {
        const behavior = read(name);
        if (!behavior) return [];
        const { script: _script, ...info } = behavior;
        return [info];
      });
    },

    /** @param {unknown} name @returns {Behavior} */
    get(name) {
      const behavior = read(checkName(name));
      if (!behavior) throw new PageError('not_found', `there is no behavior "${name}". behavior_list says which there are`);
      return behavior;
    },

    /**
     * Keeps a behavior, in place of one of that name.
     * @param {{ name: unknown, about: unknown, script: unknown, vars?: unknown }} behavior
     * @returns {BehaviorInfo}
     */
    save({ name, about, script, vars }) {
      const id = checkName(name);
      if (!dir) throw new PageError('unavailable', 'this bridge has nowhere to keep behaviors');
      if (typeof about !== 'string' || !about.trim() || about.length > MAX_ABOUT_CHARS || /[\r\n]/.test(about)) {
        throw new PageError('invalid', `about has to be one line of at most ${MAX_ABOUT_CHARS} characters: what the behavior does and what its variables mean`);
      }
      if (typeof script !== 'string' || !script.trim()) throw new PageError('invalid', 'a behavior needs a script');
      if (script.length > MAX_BEHAVIOR_CHARS) throw new PageError('too_big', `a behavior's script is at most ${MAX_BEHAVIOR_CHARS} characters`);
      const checked = checkVars(vars);
      const saved = namesIn(dir);
      if (!saved.includes(id) && saved.length >= MAX_BEHAVIORS) throw new PageError('limit', `at most ${MAX_BEHAVIORS} behaviors are kept: remove one with behavior_remove`);
      mkdirSync(dir, { recursive: true });
      // A script that begins with header lines of its own would be read as the header.
      const body = /^\/\/ (about|vars): /.test(script) ? `\n${script}` : script;
      writeFileSync(join(dir, `${id}.js`), formatBehavior({ about: about.trim(), vars: checked, script: body }));
      return { name: id, about: about.trim(), vars: checked, built_in: false };
    },

    /** @param {unknown} name @returns {{ removed: string, built_in_again: boolean }} */
    remove(name) {
      const id = checkName(name);
      if (!dir || !namesIn(dir).includes(id)) {
        if (namesIn(builtInDir).includes(id)) throw new PageError('invalid', `"${id}" comes with the bridge and cannot be removed. Save one of that name to use yours instead`);
        throw new PageError('not_found', `there is no saved behavior "${id}"`);
      }
      rmSync(join(dir, `${id}.js`));
      return { removed: id, built_in_again: namesIn(builtInDir).includes(id) };
    },
  };
}

/** @typedef {ReturnType<typeof createBehaviors>} Behaviors */
