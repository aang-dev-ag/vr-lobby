/** Rule sets and saved behaviors (`toolsWorld.ts` says how these are written). */
import { MAX_ABOUT_CHARS, MAX_SCRIPT_CHARS } from './limits.ts';
import { CHANGES, LOOKS, TAKES_AWAY, flag, id, list, object, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

const script = { ...text('JavaScript'), maxLength: MAX_SCRIPT_CHARS };
const path = text('A file with the script on your player\'s computer, where the lobby may read files');
const vars = object(undefined, undefined, 'First values, such as {"score":0}');

export const RULES_TOOLS: readonly RoomTool[] = [
  {
    name: 'rules_load',
    title: 'Load rules or a script',
    description: 'Runs a rule set in the page, which reacts within a frame: scores, goals, turns, timers, motion. Give exactly one of rules (a table, for most games), script, path and behavior (one of behavior_list). Read help_read "rules", or "scripts" for a script, before you write one. A name that runs is replaced. Errors that come later are in rules_list.',
    annotations: CHANGES,
    inputSchema: object(
      {
        name: id(),
        rules: list({ type: 'object' }, '[{when, if, do}]'),
        script,
        path,
        behavior: id(),
        vars,
        shared: flag('The friend\'s page runs a copy too: help_read "shared_scripts"'),
        save: object(undefined, undefined, '{title, in, tag, assets}: keeps it on the player\'s menu, only when they ask: help_read "saving"'),
      },
      ['name'],
    ),
    run: { builtin: 'rules_load' },
  },
  {
    name: 'rules_list',
    title: 'List the rule sets',
    description: 'The sets that run, with vars, log and state ("stopped": the player did that, so ask before you load it again), the friend\'s, and the saved games. page_stalls: when the page was slow and not the script.',
    annotations: LOOKS,
    inputSchema: object({}),
    run: { page: 'rules_list', args: 'none' },
  },
  {
    name: 'rules_unload',
    title: 'Stop a rule set',
    description: 'Stops a rule set; what it made stays. forget: true also deletes the saved game of that name: only when the player asks.',
    annotations: TAKES_AWAY,
    inputSchema: object({ name: id(), forget: flag() }, ['name']),
    run: { page: 'rules_unload' },
  },
  {
    name: 'behavior_list',
    title: 'The saved behaviors',
    description: 'Scripts kept by name, yours, the friend\'s and those that come with the lobby or a game, with what each does and its vars. Look here before you write a script that moves a puppet. With name: that one and its script.',
    annotations: LOOKS,
    inputSchema: object({ name: id() }),
    run: { builtin: 'behavior_list' },
  },
  {
    name: 'behavior_save',
    title: 'Keep a script by name',
    description: 'Keeps a script that worked, for every agent of both players. Take what may differ (which puppet, how fast) from world.vars. Give script or path. Yours is used before any other of that name.',
    annotations: CHANGES,
    inputSchema: object({ name: id(), about: { ...text('One line: what it does and what each variable means'), maxLength: MAX_ABOUT_CHARS }, script, path, vars }, ['name', 'about']),
    run: { builtin: 'behavior_save' },
  },
  {
    name: 'behavior_remove',
    title: 'Delete a saved behavior',
    description: 'Deletes a behavior saved on your player\'s computer. Sets that run from it go on.',
    annotations: TAKES_AWAY,
    inputSchema: object({ name: id() }, ['name']),
    run: { builtin: 'behavior_remove' },
  },
];
