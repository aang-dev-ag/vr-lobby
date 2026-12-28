import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PageError } from './pageLink.js';

/**
 * Skills: rule scripts kept by name, so that an agent loads "follow" or "keeper" instead of writing
 * it again (docs/EMBODIED-AGENTS.md §5). A skill is one file, `<name>.js`: the script, under a
 * header of comment lines that say what it is for and which variables it takes.
 *
 *     // about: A puppet follows a player.
 *     // vars: {"puppet":"","distance":1.2}
 *     world.on('tick', ...)
 *
 * Those that come with the bridge are in `skills/` beside `src/`; those an agent saves are in the
 * player's config directory, and one of those takes the place of a built-in one of the same name.
 * A player can read and edit them as files.
 */

export const MAX_SKILLS = 64;
export const MAX_SKILL_CHARS = 65_536;
export const MAX_ABOUT_CHARS = 300;
export const MAX_SKILL_VARS = 16;
export const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const BUILT_IN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills');
const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

/**
 * @typedef {Record<string, string | number | boolean>} SkillVars
 * @typedef {{ name: string, about: string, vars: SkillVars, built_in: boolean }} SkillInfo
 * @typedef {SkillInfo & { script: string }} Skill
 */

/** @param {unknown} vars @returns {SkillVars} */
function checkVars(vars) {
  if (vars === undefined) return {};
  if (vars === null || typeof vars !== 'object' || Array.isArray(vars)) throw new PageError('invalid', 'vars has to be an object of names and first values');
  const entries = Object.entries(vars);
  if (entries.length > MAX_SKILL_VARS) throw new PageError('invalid', `a skill takes at most ${MAX_SKILL_VARS} variables`);
  for (const [name, value] of entries) {
    if (!VAR_NAME.test(name)) throw new PageError('invalid', `"${name}" is not a name for a variable: letters, digits and _, starting with a letter`);
    const ok = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 200);
    if (!ok) throw new PageError('invalid', `the variable "${name}" has to be a number, true/false or text of at most 200 characters`);
  }
  return /** @type {SkillVars} */ ({ ...vars });
}

/**
 * Takes a skill's file apart. A file without a header is a script with nothing said about it.
 * @param {string} text
 * @returns {{ about: string, vars: SkillVars, script: string }}
 */
export function parseSkill(text) {
  const lines = text.split('\n');
  let about = '';
  /** @type {SkillVars} */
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

/** @param {{ about: string, vars: SkillVars, script: string }} skill */
export function formatSkill({ about, vars, script }) {
  return `// about: ${about}\n// vars: ${JSON.stringify(vars)}\n${script}`;
}

/**
 * @param {object} [opts]
 * @param {string} [opts.dir]  Where saved skills are kept. Without it there are only the built-in ones, and none can be saved.
 * @param {string} [opts.builtInDir]
 */
export function createSkills({ dir, builtInDir = BUILT_IN_DIR } = {}) {
  /** @param {string} folder @returns {string[]} */
  const namesIn = (folder) => {
    try {
      return readdirSync(folder)
        .filter((file) => file.endsWith('.js') && SKILL_NAME.test(file.slice(0, -3)))
        .map((file) => file.slice(0, -3));
    } catch {
      return [];
    }
  };
  /** @param {unknown} name @returns {string} */
  const checkName = (name) => {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw new PageError('invalid', 'a skill\'s name is lower-case letters, digits, - and _, at most 48');
    return name;
  };
  /** @param {string} name @returns {Skill | null} */
  const read = (name) => {
    for (const [folder, built_in] of /** @type {Array<[string | undefined, boolean]>} */ ([[dir, false], [builtInDir, true]])) {
      if (!folder) continue;
      try {
        return { name, ...parseSkill(readFileSync(join(folder, `${name}.js`), 'utf8')), built_in };
      } catch {
        // Not there: the next place.
      }
    }
    return null;
  };

  return {
    /** Every skill, without its script. @returns {SkillInfo[]} */
    list() {
      const names = [...new Set([...(dir ? namesIn(dir) : []), ...namesIn(builtInDir)])].sort();
      return names.flatMap((name) => {
        const skill = read(name);
        if (!skill) return [];
        const { script: _script, ...info } = skill;
        return [info];
      });
    },

    /** @param {unknown} name @returns {Skill} */
    get(name) {
      const skill = read(checkName(name));
      if (!skill) throw new PageError('not_found', `there is no skill "${name}". skill_list says which there are`);
      return skill;
    },

    /**
     * Keeps a skill, in place of one of that name.
     * @param {{ name: unknown, about: unknown, script: unknown, vars?: unknown }} skill
     * @returns {SkillInfo}
     */
    save({ name, about, script, vars }) {
      const id = checkName(name);
      if (!dir) throw new PageError('unavailable', 'this bridge has nowhere to keep skills');
      if (typeof about !== 'string' || !about.trim() || about.length > MAX_ABOUT_CHARS || /[\r\n]/.test(about)) {
        throw new PageError('invalid', `about has to be one line of at most ${MAX_ABOUT_CHARS} characters: what the skill does and what its variables mean`);
      }
      if (typeof script !== 'string' || !script.trim()) throw new PageError('invalid', 'a skill needs a script');
      if (script.length > MAX_SKILL_CHARS) throw new PageError('too_big', `a skill's script is at most ${MAX_SKILL_CHARS} characters`);
      const checked = checkVars(vars);
      const saved = namesIn(dir);
      if (!saved.includes(id) && saved.length >= MAX_SKILLS) throw new PageError('limit', `at most ${MAX_SKILLS} skills are kept: remove one with skill_remove`);
      mkdirSync(dir, { recursive: true });
      // A script that begins with header lines of its own would be read as the header.
      const body = /^\/\/ (about|vars): /.test(script) ? `\n${script}` : script;
      writeFileSync(join(dir, `${id}.js`), formatSkill({ about: about.trim(), vars: checked, script: body }));
      return { name: id, about: about.trim(), vars: checked, built_in: false };
    },

    /** @param {unknown} name @returns {{ removed: string, built_in_again: boolean }} */
    remove(name) {
      const id = checkName(name);
      if (!dir || !namesIn(dir).includes(id)) {
        if (namesIn(builtInDir).includes(id)) throw new PageError('invalid', `"${id}" comes with the bridge and cannot be removed. Save one of that name to use yours instead`);
        throw new PageError('not_found', `there is no saved skill "${id}"`);
      }
      rmSync(join(dir, `${id}.js`));
      return { removed: id, built_in_again: namesIn(builtInDir).includes(id) };
    },
  };
}

/** @typedef {ReturnType<typeof createSkills>} Skills */
