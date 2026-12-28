import * as z from 'zod';
import { PageError } from './pageLink.js';
import { MAX_ABOUT_CHARS, MAX_BEHAVIOR_CHARS, BEHAVIOR_NAME } from './behaviors.js';

/**
 * The MCP tools for rule sets. Their descriptions are the whole reference an agent is sure to see,
 * so they hold the language and the script API in full. What a set may do is decided by the page
 * (web/src/world/rules/), which checks everything again and answers with what to change.
 */

const setName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const entityId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const scalar = z.union([z.number(), z.string().max(200), z.boolean()]);

const when = z
  .strictObject({
    event: z.string().describe('"contact", "enter", "leave", "grab", "release", "start", "timer", or a name that an "emit" uses.'),
    id: entityId.optional().describe('Only for this entity. For enter and leave that is the sensor.'),
    tag: entityId.optional().describe('Only if the event\'s id has this tag.'),
    other: entityId.optional().describe('Only with this other entity. For enter and leave that is what went in or out.'),
    other_tag: entityId.optional().describe('Only if the other entity has this tag.'),
    peer_id: z.number().int().min(0).max(1).optional().describe('Only for this player. For grab, release and your own events.'),
    every_s: z.number().min(0.1).max(86_400).optional().describe('For "timer": seconds between two runs. The first is after that long.'),
  })
  .describe('What triggers the rule. Everything given has to match.');

const rule = z.strictObject({
  when,
  if: z
    .array(z.strictObject({ var: z.string(), op: z.enum(['==', '!=', '<', '<=', '>', '>=']), value: scalar }))
    .max(8)
    .optional()
    .describe('Conditions on variables. All must hold.'),
  do: z
    .array(z.record(z.string(), z.unknown()))
    .min(1)
    .max(16)
    .describe('Actions, carried out in order. Each is an object with one key, such as {"add":{"score":1}}.'),
});

const LOAD_DESCRIPTION = `Loads a rule set: rules that run inside the player's page and react within a frame, so that you need not poll world_events. Use it for scores, goals, turns, timers, respawning and custom motion. Give either "rules" (a table, for most games) or "script" (JavaScript, for motion and logic a table cannot express). Both players see what a set does; it runs only on your player's page (a script with "shared" also on the friend's, see SHARED SCRIPTS) and is gone when that page reloads. Loading a name again replaces that set. At most 8 sets, each at most 200 calls a second (more are dropped and logged). Spawn the entities first, then load the rules.

EVENTS (both kinds): "contact" (two bodies begin to touch; id, other), "enter" and "leave" (id is the sensor, other what went in or out), "grab" and "release" (id, peer_id), "start" (once, after loading), and any name of your own that a set emits. With the physics engine "none" there are no contact, enter or leave. A thing in a player's hand also enters sensors: keep track of grab and release if that must not count.

TABLE: {"when": {...}, "if": [...], "do": [...]}. At most 64 rules, tried in order; each sees the variables as the rules before it left them, so put "if score >= 3" after the rule that adds, and note that two rules that switch a variable back and forth both run on the same event. In a contact either body can be the one you name. Declare every variable in "vars" with its first value (at most 64: numbers, texts up to 200 characters, true/false).
Actions:
{"set":{"turn":"red"}} · {"add":{"score":1}} (negative subtracts)
{"update":{"id":"board","patch":{...}}} as in world_update · {"spawn":{...}} as in world_spawn · {"remove":"ball"}
{"reset":"ball"}: back, at rest, to where it was when the set was loaded, or where the set spawned it
{"physics":{...}} as in world_set_physics · {"say":"text"}: a caption for your player
{"emit":{"name":"scored","id":"ball","data":{"n":1}}}: your own event, for other rules, agents and the friend's side; id, other, data optional
{"play":"bell"} · {"stop":"bell"}: the entity's sound
In any text, {name} is replaced by that variable and {id}, {other} by the event's entities, also in ids: {"remove":"{other}"}. Numbers cannot be templated, and there is no arithmetic but add: use a script for that.
Example 1, a goal that counts, tells who wins, and puts the ball back:
{"name":"goal-game","vars":{"score":0},"rules":[{"when":{"event":"enter","id":"goal","other_tag":"ball"},"do":[{"add":{"score":1}},{"update":{"id":"score","patch":{"label":{"text":"{score}","size":0.2}}}},{"reset":"{other}"}]},{"when":{"event":"enter","id":"goal"},"if":[{"var":"score","op":">=","value":3}],"do":[{"say":"You win!"},{"set":{"score":0}}]}]}
Example 2, a countdown that starts when the button is picked up:
{"name":"countdown","vars":{"left":0},"rules":[{"when":{"event":"grab","id":"button"},"do":[{"set":{"left":10}}]},{"when":{"event":"timer","every_s":1},"if":[{"var":"left","op":">","value":0}],"do":[{"add":{"left":-1}},{"update":{"id":"clock","patch":{"label":{"text":"{left}"}}}},{"emit":{"name":"second-passed"}}]},{"when":{"event":"second-passed"},"if":[{"var":"left","op":"==","value":0}],"do":[{"say":"Time is up"}]}]}

SCRIPT: plain JavaScript (at most 64 KiB, await works at the top level) in a sandbox without network, storage, DOM, eval or imports; it has Math, timers and the object world:
world.on(event, fn) with fn({name, id, other, peer_id, data}); "start" gives {resumed}: true when the page has just updated itself and the script starts over with its vars; "tick" gives {dt, time} in seconds, at most 30 times a second. Returns a function that removes the handler.
world.get(id), world.entities(tag?): copies of entities as they are now, at once. world.players(): {local, remote} as in world_get, remote may be null. world.puppets(): the puppets of both players, as in world_get under players.puppets. await world.puppet.sense(id, {radius, tag, max}): what that puppet perceives, as the tool puppet_sense; ask it every tick to steer a puppet by what is near it and what flies towards it. world.puppet.spawn({id, name, pos, look_at}), .move(id, pos, speed) (sets it gliding and answers at once), .look(id, [x, y, z]), .pose(id, pos, rot?) (puts it there now, for steering it every tick) and .remove(id): heads in the room that the script moves, each a call like world.spawn. A puppet has two hands ('left', 'right'): world.puppet.grab(id, entityId, hand?) takes a grabbable entity, going to it first, and its promise is kept when the hand has it; .release(id, {hand, at}) lets go, put down at a point if at is given; .throw(id, [x, y, z], {hand, speed}) throws it to come down there; .reach(id, [x, y, z] or null, hand?) holds a hand out, for steering it every tick with what it holds. world.wake(puppetId, text) asks the agent whose body that puppet is to take a turn: the text reaches it as a prompt marked as from this rule set, for 'your turn' in a game with what it needs to know to move; at most 6 a minute for one agent, and not from the friend's copy of a shared script. world.puppet.catch(id, {entities, tag, hand, move, speed}) is a standing order: the puppet then catches by itself what of those flies within reach of a free hand, and with move: true goes to where it comes down if it gets there in time; catch(id, null) ends it. world.on('grab') and world.on('release') say which puppet did it in event.data.puppet, and a catch has event.data.caught. world.physics, world.peerId. world.shared and world.home: see SHARED SCRIPTS; false and true in a script that is not shared.
await world.spawn(spec) and world.update(id, patch) give the entity, world.setPhysics(config) the physics, world.remove(id) true. They reject with an error that has code and message.
world.setPose(id, [x,y,z], [x,y,z,w]?): moves a body of type "kinematic", or an entity without a body, smoothly; call it on each tick for motion of your own. It does not count towards the 200 calls. Ignored while a player holds the thing, and for dynamic and fixed bodies (use update with linvel).
world.say(text), world.emit(name, {id, other, data}?), world.play(id), world.stop(id).
world.vars: like the table's variables; kept through a page update and shown by rules_list. Other variables are not kept. world.log(...) goes to the log in rules_list.
A script that does not yield for 2 seconds is stopped, and so is one with 20 errors in a row. If it cannot start, this call fails and says why, with the line.
Example 3, a platform that goes up and down (kinematic body "lift"):
{"name":"lift","script":"const from = world.get('lift').pos;\\nworld.on('tick', ({ time }) => world.setPose('lift', [from[0], from[1] + 0.3 * Math.sin(time), from[2]]));"}
Example 4, a ball that speeds up with every hit:
{"name":"faster","vars":{"hits":0},"script":"world.on('contact', async ({ id, other }) => {\\n  if (id !== 'ball' && other !== 'ball') return;\\n  world.vars.hits++;\\n  await world.update('counter', { label: { text: world.vars.hits + ' hits' } });\\n  await world.update('ball', { linvel: [0, 2 + 0.2 * world.vars.hits, 0] });\\n});"}

SHARED SCRIPTS: with "shared": true (scripts only) the friend's page runs a copy of the script too, in the same sandbox with the same limits, started with the same "vars". Use it when the script simulates what a player holds or throws: your page hears of the friend's hand about a quarter of a second late, their own page does not. In both copies world.shared is true; world.home is true on your player's page and false in the friend's copy; world.peerId is the player of the page the copy runs on. Nothing is kept equal between the two: each has its own world.vars and both see the same entities, so write one script that asks world.home. The pattern: each copy simulates only what its own player (world.peerId) holds, and leaves the other player's things alone; the home copy alone builds the game (the friend's copy waits for the entities to arrive), keeps the score and decides; the copies talk with world.emit, which reaches both (an event's data holds up to 16 numbers, true/false or texts of up to 200 characters). The friend's page may be too old to run a copy, its player may stop the copy, and a friend may arrive later (the copy then starts from the beginning): have the friend's copy emit a hello on "start" and now and then, and let the home copy do everything itself until it hears one and again when they stop. rules_list shows "friend_copy" for a shared set: "running", "stopped" (their player stopped it, or it failed; the reason is in the log) or "none" (no friend, or their page has not said that it runs). Both copies also get the event "rules-copy" with data {name, on} when the friend's copy starts running or stops.

SAVING A GAME: with "save" the set is also kept in the player's browser as a game of theirs, with a button on their wrist menu that starts and stops it without you, also after the page was reloaded. Give it only when the player asks to keep a game, and make the set build the whole game itself (spawn everything in the script, or in a "start" rule), since a saved game starts in an empty room. "tag": give every entity of the game this tag, and stopping the game removes them. "assets": the hashes its entities use, which are stored with it. At most 6 games; saving under the same name replaces.

Returns {name, kind, state, vars, log}, and for a shared script {shared, friend_copy}. Look at rules_list after a while: what went wrong later is in the log.`;

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {object} deps
 * @param {import('./pageLink.js').PageLink} deps.page
 * @param {(run: () => Promise<unknown>) => Promise<any>} deps.reply  Turns the page's refusals into tool errors.
 * @param {import('./behaviors.js').Behaviors} deps.behaviors  The scripts kept by name.
 */
export function registerRulesTools(server, { page, reply, behaviors }) {
  const behaviorName = z.string().regex(BEHAVIOR_NAME);
  server.registerTool(
    'rules_load',
    {
      title: 'Load rules or a script',
      description: LOAD_DESCRIPTION,
      inputSchema: z.strictObject({
        name: setName.describe('Your name for the set: lower-case letters, digits, - and _.'),
        rules: z.array(rule).min(1).max(64).optional().describe('A table of rules. Leave out if you give a script.'),
        script: z.string().max(65_536).optional().describe('JavaScript. Leave out if you give rules or a behavior.'),
        behavior: behaviorName.optional().describe('The name of a behavior from behavior_list, in place of a script: its script is loaded, with its variables where you give none.'),
        vars: z
          .record(z.string(), scalar)
          .optional()
          .describe('Variables and their first values, such as {"score":0}. Names: letters, digits and _, starting with a letter; not "id" or "other".'),
        shared: z
          .boolean()
          .optional()
          .describe('Scripts only: the friend\'s page runs a copy of the script too. See SHARED SCRIPTS. Default false.'),
        save: z
          .strictObject({
            title: z.string().min(1).max(28).describe('What the player reads on the wrist menu.'),
            tag: entityId.optional().describe('Tag of the game\'s entities: they are removed when the player stops the game.'),
            assets: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(64).optional().describe('Hashes from world_upload_asset that the game\'s entities use.'),
          })
          .optional()
          .describe('Keeps the set as a game on the player\'s wrist menu. Only when the player asks for that.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) =>
      reply(async () => {
        const { behavior, ...rest } = args;
        if (behavior === undefined) return page.request('rules_load', rest);
        if (rest.rules !== undefined || rest.script !== undefined) throw new PageError('invalid', 'give a behavior, a script or rules, not several');
        const { script, vars } = behaviors.get(behavior);
        return page.request('rules_load', { ...rest, script, vars: { ...vars, ...rest.vars } });
      }),
  );

  server.registerTool(
    'behavior_list',
    {
      title: 'The behaviors kept by name',
      description:
        'Behaviors are rule scripts kept by name on the player\'s computer, so that you load one instead of writing it again: ' +
        'rules_load {"name":"tail","behavior":"follow","vars":{"puppet":"p1"}}. Look here before you write a script that moves a ' +
        'puppet: there may be one already. Returns { behaviors }, each with name, about (what it does and what its variables ' +
        'mean), vars (the variables it takes and their defaults) and built_in. With "name": that one, with its script, to ' +
        'read it or to improve it and save it again.',
      inputSchema: z.strictObject({ name: behaviorName.optional().describe('Only this one, with its script.') }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    (args) => reply(async () => (args.name === undefined ? { behaviors: behaviors.list() } : { behavior: behaviors.get(args.name) })),
  );

  server.registerTool(
    'behavior_save',
    {
      title: 'Keep a script as a behavior',
      description:
        'Keeps a script under a name, for you and for every other agent of this player, also after a restart. Save one ' +
        'once it has worked in the room and is worth using again, and write it so that it takes what differs from time to ' +
        'time (which puppet, which tag, how fast) from world.vars. A behavior of that name is replaced; one that comes with ' +
        'the bridge is left as it is and yours is used instead. Returns { name, about, vars, built_in }.',
      inputSchema: z.strictObject({
        name: behaviorName.describe('Lower-case letters, digits, - and _.'),
        about: z.string().min(1).max(MAX_ABOUT_CHARS).describe('One line: what it does, and what each variable means. This is all another agent reads before it loads it.'),
        script: z.string().min(1).max(MAX_BEHAVIOR_CHARS).describe('The script, as for rules_load.'),
        vars: z.record(z.string(), scalar).optional().describe('The variables it takes, with their defaults, such as {"puppet":"","speed":1.5}.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) => reply(async () => behaviors.save(args)),
  );

  server.registerTool(
    'behavior_remove',
    {
      title: 'Forget a behavior',
      description:
        'Deletes a saved behavior. Rule sets that were loaded from it run on. One that comes with the bridge cannot be removed; ' +
        'if yours had taken its place, the built-in one is used again. Returns { removed, built_in_again }.',
      inputSchema: z.strictObject({ name: behaviorName }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (args) => reply(async () => behaviors.remove(args.name)),
  );

  server.registerTool(
    'rules_unload',
    {
      title: 'Stop and remove a rule set',
      description:
        'Stops a rule set and forgets its variables and log. What it made in the room stays: remove that with world_remove. ' +
        'With "forget": true the saved game of that name is deleted from the player\'s wrist menu as well, whether it is loaded or not: only when the player asks for that.',
      inputSchema: z.strictObject({
        name: setName.describe('Name of the set, from rules_load or rules_list.'),
        forget: z.boolean().optional().describe('Also delete the saved game of this name. Default false.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (args) => reply(() => page.request('rules_unload', args)),
  );

  server.registerTool(
    'rules_list',
    {
      title: 'Look at the rule sets',
      description:
        'Returns {sets, friend, saved}. Each of sets has name, kind ("table" or "script"), state, vars as they are now, and log: the last ' +
        '30 lines of what it logged and what failed, with the seconds since it was loaded. state is "running", "stopped" (the ' +
        'player stopped it: ask before you load it again) or "error", with a reason. friend names the sets that the other ' +
        'player\'s agent runs; you cannot see into those, also when one is a shared script of which your player\'s page runs a copy. A shared ' +
        'script of yours also has shared: true and friend_copy: "none", "running" or "stopped" (see rules_load). saved lists the games kept on the player\'s wrist menu (see "save" in ' +
        'rules_load): name, title and whether each is running.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => reply(() => page.request('rules_list', {})),
  );
}
