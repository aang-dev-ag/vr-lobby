/**
 * Rule sets, saved behaviors, windows and the prototypes. Their names, descriptions and argument schemas, and how each is carried out (`run`).
 * The descriptions are the whole reference an agent is sure to see. Limits and choices come from
 * where the page enforces them.
 */
import { ASSET_FOLDER_CHARS } from '../../world/rules/assetFolders.ts';
import { SAVED_GAME_MAX_ASSETS, SAVED_GAME_TITLE_CHARS } from '../../world/rules/savedGames.ts';
import { RULES_MAX_ACTIONS, RULES_MAX_CONDITIONS, RULES_MAX_RULES, RULES_MAX_TIMER_S, RULES_MAX_VAR_CHARS, RULES_MIN_TIMER_S } from '../../world/rules/types.ts';
import { MAX_ABOUT_CHARS, MAX_SCRIPT_CHARS } from './limits.ts';
import { ASSET_PATTERN, PLACES, RULE_OPERATORS, id } from './schema.ts';
import type { RoomTool } from './schema.ts';

const SCRIPT_PATH =
  'In place of script: the path of a file with the script, UTF-8 text, on the computer the bridge runs on. Absolute, or relative to a folder the bridge may read. Only where that computer lets the lobby read files; otherwise send script.';

export const RULES_TOOLS: readonly RoomTool[] = [
  {
    name: 'rules_load',
    title: 'Load rules or a script',
    description: 'Loads a rule set: rules that run inside the player\'s page and react within a frame, so that you need not poll world_events. Use it for scores, goals, turns, timers, respawning and custom motion. Give either "rules" (a table, for most games) or "script" (JavaScript, for motion and logic a table cannot express); in place of a script\'s text, "path" names a file that holds it, and "behavior" one that is kept by name. Both players see what a set does; it runs only on your player\'s page (a script with "shared" also on the friend\'s, see SHARED SCRIPTS) and is gone when that page reloads. Loading a name again replaces that set. At most 16 sets, each at most 200 calls a second (more are dropped and logged). Spawn the entities first, tagging those of one game with one g-<name> tag (see world_spawn), then load the rules. A player can move such a set at any time: reset follows it, but positions written in a rule or a script do not, so work out positions from where an entity of the set is now.\n\nEVENTS (both kinds): "contact" (two bodies begin to touch; id, other), "enter" and "leave" (id is the sensor, other what went in or out), "grab" and "release" (id, peer_id), "start" (once, after loading), and any name of your own that a set emits. With the physics engine "none" there are no contact, enter or leave. A thing in a player\'s hand also enters sensors: keep track of grab and release if that must not count.\n\nTABLE: {"when": {...}, "if": [...], "do": [...]}. At most 64 rules, tried in order; each sees the variables as the rules before it left them, so put "if score >= 3" after the rule that adds, and note that two rules that switch a variable back and forth both run on the same event. In a contact either body can be the one you name. Declare every variable in "vars" with its first value (at most 64: numbers, texts up to 200 characters, true/false).\nActions:\n{"set":{"turn":"red"}} · {"add":{"score":1}} (negative subtracts)\n{"update":{"id":"board","patch":{...}}} as in world_update · {"spawn":{...}} as in world_spawn · {"remove":"ball"}\n{"reset":"ball"}: back, at rest, to where it was when the set was loaded, or where the set spawned it\n{"physics":{...}} as in world_set_physics · {"say":"text"}: shown above the thing of the event, or the set\'s things, to a player near it\n{"emit":{"name":"scored","id":"ball","data":{"n":1}}}: your own event, for other rules, agents and the friend\'s side; id, other, data optional\n{"play":"bell"} · {"stop":"bell"}: the entity\'s sound\nIn any text, {name} is replaced by that variable and {id}, {other} by the event\'s entities, also in ids: {"remove":"{other}"}. Numbers cannot be templated, and there is no arithmetic but add: use a script for that.\nExample 1, a goal that counts, tells who wins, and puts the ball back:\n{"name":"goal-game","vars":{"score":0},"rules":[{"when":{"event":"enter","id":"goal","other_tag":"ball"},"do":[{"add":{"score":1}},{"update":{"id":"score","patch":{"label":{"text":"{score}","size":0.2}}}},{"reset":"{other}"}]},{"when":{"event":"enter","id":"goal"},"if":[{"var":"score","op":">=","value":3}],"do":[{"say":"You win!"},{"set":{"score":0}}]}]}\nExample 2, a countdown that starts when the button is picked up:\n{"name":"countdown","vars":{"left":0},"rules":[{"when":{"event":"grab","id":"button"},"do":[{"set":{"left":10}}]},{"when":{"event":"timer","every_s":1},"if":[{"var":"left","op":">","value":0}],"do":[{"add":{"left":-1}},{"update":{"id":"clock","patch":{"label":{"text":"{left}"}}}},{"emit":{"name":"second-passed"}}]},{"when":{"event":"second-passed"},"if":[{"var":"left","op":"==","value":0}],"do":[{"say":"Time is up"}]}]}\n\nSCRIPT: plain JavaScript (at most 64 KiB, await works at the top level) in a sandbox without network, storage, DOM, eval or imports; it has Math, timers and the object world:\nworld.on(event, fn) with fn({name, id, other, peer_id, data}); "start" gives {resumed}: true when the page has just updated itself and the script starts over with its vars; "tick" gives {dt, time} in seconds, at most 30 times a second. Returns a function that removes the handler.\nworld.get(id), world.entities(tag?): copies of entities as they are now, at once. world.players(): {local, remote} as in world_get, remote may be null. world.puppets(): the puppets of both players, as in world_get under players.puppets; each has speaking (true from when what its agent said is taken to be spoken until its last sound is over, also between sentences and while a player holds it) and voice (\'silent\', \'queued\', \'speaking\', \'paused\'). world.on(\'puppet_voice\', ({data, peer_id}) => …) hears each change, with data {puppet, voice, speaking} and peer_id of the player the puppet belongs to: to act when a puppet has finished speaking, wait for data.speaking false of that puppet, with a timeout of your own (setTimeout), since a player can hold it. await world.puppet.sense(id, {radius, tag, max}): what that puppet perceives, as the tool puppet_sense; ask it every tick to steer a puppet by what is near it and what flies towards it. world.puppet.spawn({id, name, pos, look_at}), .move(id, pos, speed) (sets it gliding and answers at once), .look(id, [x, y, z]), .pose(id, pos, rot?) (puts it there now, for steering it every tick) and .remove(id): heads in the room that the script moves, each a call like world.spawn. A puppet has two hands (\'left\', \'right\'): world.puppet.grab(id, entityId, hand?) takes a grabbable entity, going to it first, and its promise is kept when the hand has it; .release(id, {hand, at}) lets go, put down at a point if at is given; .throw(id, [x, y, z], {hand, speed}) throws it to come down there; .reach(id, [x, y, z] or null, hand?) holds a hand out, for steering it every tick with what it holds. world.wake(puppetId, text) asks the agent whose body that puppet is to take a turn: the text reaches it as a prompt marked as from this rule set, for \'your turn\' in a game with what it needs to know to move; at most 6 a minute for one agent. In a shared script each copy wakes the agents of the player it runs for. The agent is told who last acted in the set, so that it knows whether your player or the friend made the move. world.puppet.catch(id, {entities, tag, hand, move, speed}) is a standing order: the puppet then catches by itself what of those flies within reach of a free hand, and with move: true goes to where it comes down if it gets there in time; catch(id, null) ends it. world.window.show(id, code, {on, place, billboard}), .patch(id, code) and .close(id) give the set windows of its own, as the tools window_show, window_patch and window_close: write code after window_help, and let its EventButtons reach world.on, with peer_id the player who pressed. Windows stay fixed by default: pass on to stand above and follow an entity\'s position and horizontal +Z facing (recommended for mini-game scoreboards and controls), and pass billboard: true only when you explicitly want the window to turn toward each viewer every frame. Both players see and press them, but for one with a Video of your player\'s own screen, which they share themselves. In the friend\'s copy of a shared script these calls succeed and open nothing: the window in the room is the home page\'s, and its EventButtons reach both copies. They close when the set ends, and a saved game brings them back, so give a game its windows this way; at most 10 of these calls a second. world.on(\'grab\') and world.on(\'release\') say which puppet did it in event.data.puppet, and a catch has event.data.caught. world.physics, world.peerId. world.shared and world.home: see SHARED SCRIPTS; false and true in a script that is not shared.\nawait world.spawn(spec) and world.update(id, patch) give the entity, world.setPhysics(config) the physics, world.remove(id) true. They reject with an error that has code and message.\nworld.setPose(id, [x,y,z], [x,y,z,w]?): moves a body of type "kinematic", or an entity without a body, smoothly; call it on each tick for motion of your own. It does not count towards the 200 calls. Ignored while a player holds the thing, and for dynamic and fixed bodies (use update with linvel).\nworld.say(text, {at}?) shows text above a thing, to a player near it (2.5 m): at, else the thing of the event at hand, else the set\'s things (spawned by it or tagged g-<set name>). world.emit(name, {id, other, data}?), world.play(id), world.stop(id).\nworld.vars: like the table\'s variables; kept through a page update and shown by rules_list. Other variables are not kept. world.log(...) goes to the log in rules_list.\nA script that does not yield for 2 seconds is stopped, and so is one with 20 errors in a row. If it cannot start, this call fails and says why, with the line.\nExample 3, a platform that goes up and down (kinematic body "lift"):\n{"name":"lift","script":"const from = world.get(\'lift\').pos;\\nworld.on(\'tick\', ({ time }) => world.setPose(\'lift\', [from[0], from[1] + 0.3 * Math.sin(time), from[2]]));"}\nExample 4, a ball that speeds up with every hit:\n{"name":"faster","vars":{"hits":0},"script":"world.on(\'contact\', async ({ id, other }) => {\\n  if (id !== \'ball\' && other !== \'ball\') return;\\n  world.vars.hits++;\\n  await world.update(\'counter\', { label: { text: world.vars.hits + \' hits\' } });\\n  await world.update(\'ball\', { linvel: [0, 2 + 0.2 * world.vars.hits, 0] });\\n});"}\n\nSHARED SCRIPTS: with "shared": true (scripts only) the friend\'s page runs a copy of the script too, in the same sandbox with the same limits, started with the same "vars". Use it when the script simulates what a player holds or throws: your page hears of the friend\'s hand about a quarter of a second late, their own page does not. In both copies world.shared is true; world.home is true on your player\'s page and false in the friend\'s copy; world.peerId is the player of the page the copy runs on. Nothing is kept equal between the two: each has its own world.vars and both see the same entities, so write one script that asks world.home. The pattern: each copy simulates only what its own player (world.peerId) holds, and leaves the other player\'s things alone; the home copy alone builds the game (the friend\'s copy waits for the entities to arrive), keeps the score and decides; the copies talk with world.emit, which reaches both (an event\'s data holds up to 16 numbers, true/false or texts of up to 200 characters). The friend\'s page may be too old to run a copy, its player may stop the copy, and a friend may arrive later (the copy then starts from the beginning): have the friend\'s copy emit a hello on "start" and now and then, and let the home copy do everything itself until it hears one and again when they stop. rules_list shows "friend_copy" for a shared set: "running", "stopped" (their player stopped it, or it failed; the reason is in the log) or "none" (no friend, or their page has not said that it runs). Both copies also get the event "rules-copy" with data {name, on} when the friend\'s copy starts running or stops.\n\nSAVING A GAME: with "save" the set is also kept in the player\'s browser as a game of theirs, with a button on their wrist menu that starts and stops it without you, also after the page was reloaded. Give it only when the player asks to keep a game, and make the set build the whole game itself (spawn everything in the script, or in a "start" rule), since a saved game starts in an empty room. "tag": give every entity of the game this tag, and stopping the game removes them. Make it a "g-<name>" tag, which also gives the game one gizmo. "assets": the hashes its entities use, which are stored with it. Saving under the same name replaces.\n\nART AND OTHER THINGS TO KEEP: a sculpture, a scene or an experiment is kept the same way: a set that builds it, saved with "in", the folder of the menu\'s Assets tab it goes into: "games" (where it goes without "in"), "art", "experiments", or a name of your own or the player\'s, which makes that folder (at most 12 folders; lower-case letters, digits, spaces, - and _). When a player asks you to save your artwork, write a script that spawns it again as it stands, tag its entities, and save it with "in":"art"; build it relative to where world.players().local is then if it should appear in front of them and not where it stood. It comes back fixed where the script puts it: give it nothing that turns to face the viewer (no billboard). The player brings it back with its switch at any time and can move it to another folder; so can you, with settings_set of games.folder.<name> to the folder (settings_set of games.new_folder makes one first). At most 48 saved things and 3 million characters of them together, their assets included.\n\nGAMES AS FILES: a game can also be a folder on your player\'s computer, games/<folder>/ inside a folder that the bridge may read, with game.json and its scripts. It is on their wrist menu by itself, with no call of yours, and each start reads the files anew. game.json: {"title":"Ring toss","name":"ringtoss","script":"main.js","shared":true,"tag":"g-ringtoss","in":"games","vars":{"score":0},"behaviors":[{"name":"ringtoss-thrower","about":"one line","vars":{},"script":"thrower.js"}]}; only title and script are needed, and name is the folder\'s unless given. "assets":["sounds/ding.wav"] names up to 8 model, picture and sound files of the folder (1 MiB each), which the page puts into the room before the script starts: the script uses each by its hash, as world_upload_asset gives it. If you can write files there and your player wants a game kept as files, write them instead of using "save". rules_list says what is wrong with a game that does not show.\n\nReturns {name, kind, state, vars, log}, and for a shared script {shared, friend_copy}. Look at rules_list after a while: what went wrong later is in the log.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: id('Your name for the set: lower-case letters, digits, - and _.'),
        rules: {
          description: 'A table of rules. Leave out if you give a script.',
          minItems: 1,
          maxItems: RULES_MAX_RULES,
          type: 'array',
          items: {
            type: 'object',
            properties: {
              when: {
                type: 'object',
                properties: {
                  event: { type: 'string', description: '"contact", "enter", "leave", "grab", "release", "start", "timer", or a name that an "emit" uses.' },
                  id: id('Only for this entity. For enter and leave that is the sensor.'),
                  tag: id('Only if the event\'s id has this tag.'),
                  other: id('Only with this other entity. For enter and leave that is what went in or out.'),
                  other_tag: id('Only if the other entity has this tag.'),
                  peer_id: { description: 'Only for this player. For grab, release and your own events.', type: 'integer', minimum: 0, maximum: 1 },
                  every_s: {
                    description: 'For "timer": seconds between two runs. The first is after that long.',
                    type: 'number',
                    minimum: RULES_MIN_TIMER_S,
                    maximum: RULES_MAX_TIMER_S,
                  },
                },
                required: ['event'],
                additionalProperties: false,
                description: 'What triggers the rule. Everything given has to match.',
              },
              if: {
                description: 'Conditions on variables. All must hold.',
                maxItems: RULES_MAX_CONDITIONS,
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    var: { type: 'string' },
                    op: { type: 'string', enum: RULE_OPERATORS },
                    value: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: RULES_MAX_VAR_CHARS }, { type: 'boolean' }] },
                  },
                  required: ['var', 'op', 'value'],
                  additionalProperties: false,
                },
              },
              do: {
                minItems: 1,
                maxItems: RULES_MAX_ACTIONS,
                type: 'array',
                items: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} },
                description: 'Actions, carried out in order. Each is an object with one key, such as {"add":{"score":1}}.',
              },
            },
            required: ['when', 'do'],
            additionalProperties: false,
          },
        },
        script: { description: 'JavaScript. Leave out if you give rules, a behavior or a path.', type: 'string', maxLength: MAX_SCRIPT_CHARS },
        path: { description: SCRIPT_PATH, type: 'string', minLength: 1 },
        behavior: id('The name of a behavior from behavior_list, in place of a script: its script is loaded on your player\'s page, with its variables where you give none. One of a game in the games folder is read from its file, and one that only the friend has is fetched from their page.'),
        vars: {
          description: 'Variables and their first values, such as {"score":0}. Names: letters, digits and _, starting with a letter; not "id" or "other".',
          type: 'object',
          propertyNames: { type: 'string' },
          additionalProperties: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: RULES_MAX_VAR_CHARS }, { type: 'boolean' }] },
        },
        shared: { description: 'Scripts only: the friend\'s page runs a copy of the script too. See SHARED SCRIPTS. Default false.', type: 'boolean' },
        save: {
          description: 'Keeps the set as a game, or as art or another thing to recall, on the player\'s menu. Only when the player asks for that.',
          type: 'object',
          properties: {
            title: { type: 'string', minLength: 1, maxLength: SAVED_GAME_TITLE_CHARS, description: 'What the player reads on the wrist menu.' },
            in: { type: 'string', minLength: 1, maxLength: ASSET_FOLDER_CHARS, description: 'The folder of the Assets tab it is filed in: "games" (the default), "art", "experiments" or another name, which makes that folder. See ART AND OTHER THINGS TO KEEP.' },
            tag: id('Tag of the game\'s entities: they are removed when the player stops the game. A "g-<name>" tag also gives them one gizmo between them.'),
            assets: {
              description: 'Hashes from world_upload_asset that the game\'s entities use.',
              maxItems: SAVED_GAME_MAX_ASSETS,
              type: 'array',
              items: { type: 'string', pattern: ASSET_PATTERN },
            },
          },
          required: ['title'],
          additionalProperties: false,
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    run: { builtin: 'rules_load' },
  },
  {
    name: 'behavior_list',
    title: 'The behaviors kept by name',
    description: 'Behaviors are rule scripts kept by name on the players\' computers, so that you load one instead of writing it again: rules_load {"name":"tail","behavior":"follow","vars":{"puppet":"p1"}}. Look here before you write a script that moves a puppet: there may be one already. Returns { behaviors }, each with name, about (what it does and what its variables mean), vars (the variables it takes and their defaults) and built_in. Those with game come with that game, which is files in the games folder on your player\'s computer (see GAMES AS FILES in rules_load). Those marked friend: true are on the friend\'s computer, saved or with a game, while the friend is here; you read and load them like your player\'s own. For a name that several have, your player\'s saved one counts first, then the one that comes with the lobby, then that of a game, then the friend\'s. With "name": that one, with its script, to read it or to improve it and save it again.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: { name: id('Only this one, with its script.') }, additionalProperties: false },
    run: { builtin: 'behavior_list' },
  },
  {
    name: 'behavior_save',
    title: 'Keep a script as a behavior',
    description: 'Keeps a script under a name, for you and for every other agent of this player, also after a restart; the friend\'s agents can read and load it too while both are here. It is kept on your player\'s computer only: to change a behavior of the friend\'s, read it and save your own copy, which is then the one you get by that name. Save one once it has worked in the room and is worth using again, and write it so that it takes what differs from time to time (which puppet, which tag, how fast) from world.vars. A behavior of that name is replaced; one that comes with the lobby or with a game in the games folder is left as it is, files included, and yours is used instead. Give either script or path. Returns { name, about, vars, built_in }.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: id('Lower-case letters, digits, - and _.'),
        about: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_ABOUT_CHARS,
          description: 'One line: what it does, and what each variable means. This is all another agent reads before it loads it.',
        },
        script: { type: 'string', minLength: 1, maxLength: MAX_SCRIPT_CHARS, description: 'The script, as for rules_load.' },
        path: { description: SCRIPT_PATH, type: 'string', minLength: 1 },
        vars: {
          description: 'The variables it takes, with their defaults, such as {"puppet":"","speed":1.5}.',
          type: 'object',
          propertyNames: { type: 'string' },
          additionalProperties: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: RULES_MAX_VAR_CHARS }, { type: 'boolean' }] },
        },
      },
      required: ['name', 'about'],
      additionalProperties: false,
    },
    run: { builtin: 'behavior_save' },
  },
  {
    name: 'behavior_remove',
    title: 'Forget a behavior',
    description: 'Deletes a behavior saved on your player\'s computer; the friend\'s, and those of a game in the games folder, cannot be removed from here. Rule sets that were loaded from it run on. One that comes with the lobby cannot be removed; if yours had taken its place, the built-in one is used again. Returns { removed, built_in_again }.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { name: id() }, required: ['name'], additionalProperties: false },
    run: { builtin: 'behavior_remove' },
  },
  {
    name: 'rules_unload',
    title: 'Stop and remove a rule set',
    description: 'Stops a rule set and forgets its variables and log. What it made in the room stays: remove that with world_remove. With "forget": true the saved game of that name is deleted from the player\'s wrist menu as well, whether it is loaded or not: only when the player asks for that. A game that is files in the games folder (folder: true in rules_list) cannot be deleted from here: it stays on the menu until your player deletes its folder.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: id('Name of the set, from rules_load or rules_list.'),
        forget: { description: 'Also delete the saved game of this name; not one with folder: true. Default false.', type: 'boolean' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    run: { page: 'rules_unload' },
  },
  {
    name: 'rules_list',
    title: 'Look at the rule sets',
    description: 'Returns {sets, friend, saved}. Each of sets has name, kind ("table" or "script"), state, vars as they are now, and log: the last 30 lines of what it logged and what failed, with the seconds since it was loaded. state is "running", "stopped" (the player stopped it: ask before you load it again) or "error", with a reason. page_stalls, where there were any, lists when the page or the browser was slow and not a script, as {ago_s, for_s, what: "page" or "sandbox"}: a script that "did not answer" at such a time was probably not at fault, and the page starts it again once by itself; the same reason with no stall near it means a loop in the script. friend names the sets that the other player\'s agent runs; you cannot see into those, also when one is a shared script of which your player\'s page runs a copy. A shared script of yours also has shared: true and friend_copy: "none", "running" or "stopped" (see rules_load). saved lists what is kept on the player\'s menu, games, art and the rest (see "save" in rules_load): name, title, in (its folder of the Assets tab) and whether each is running; those with folder: true are files in the games folder on your player\'s computer, not saved by an agent. games_folder_problems, where there is one, lists what of that folder was left out and why.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'rules_list', args: 'none' },
  },
  {
    name: 'window_help',
    title: 'How to write a window',
    description: 'Returns { help, open, max }. help is how to write a window in openui-lang: the syntax, every component with its arguments, rules and examples, made by the page that will draw it. Read it before your first window_show. open lists the windows in the room now.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'window_help' },
  },
  {
    name: 'window_show',
    title: 'Show your player a window',
    description: 'Opens a window in the room that your player can read, press, move, resize and close, or replaces the window of the same id. Use it for what does not fit a caption: a status, a list, numbers, a choice to press. Windows stay fixed by default (no billboarding); pass billboard: true only when billboarding is explicitly wanted. Buttons with @ToAssistant arrive as your player\'s request; an EventButton acts on your rule sets at once, without you. Both players see it and press it, the friend\'s press acting as your player\'s, unless your player makes it private; one with a Video of your player\'s own screen is private until they share it. Returns { id, problems }: problems is what was left out and why. Call window_help first.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Your name for the window.'),
        code: { type: 'string', minLength: 1, maxLength: 16000, description: 'The window\'s program in openui-lang: root = Window("Title", [...]).' },
        on: id('Id of an entity of the world the window is to stand above and follow (position and horizontal +Z facing, without billboarding unless billboard is true). Recommended for mini-game scoreboards and controls.'),
        place: { type: 'string', enum: PLACES, description: 'Where to put it, seen from the player. Default front; one that is open stays where it is. A new window of yours opens at your puppet instead, without on, when your player is more than 2.5 m from it and has not spoken to you for two minutes.' },
        billboard: { type: 'boolean', description: 'Turn the window to face each viewer every frame. Default false: windows stay fixed (following an anchored entity\'s +Z facing when on is set, which is recommended for mini-game scoreboards and controls). Pass true only when billboarding is explicitly wanted.' },
      },
      required: ['id', 'code'],
      additionalProperties: false,
    },
    run: { page: 'window_show', caller: 'agent' },
  },
  {
    name: 'window_patch',
    title: 'Change an open window',
    description: 'Changes a window that is open: code holds only the statements that are new or different, under the same names; name = null removes one. The window stays where the player put it. Returns { id, problems }. Answers not_found when the player has closed it.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('The window, from window_show.'),
        code: { type: 'string', minLength: 1, maxLength: 16000, description: 'The statements that change.' },
      },
      required: ['id', 'code'],
      additionalProperties: false,
    },
    run: { page: 'window_patch' },
  },
  {
    name: 'window_close',
    title: 'Close windows',
    description: 'Closes the window of that id or, without one, every window an agent opened. Returns { closed }.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { id: id() }, additionalProperties: false },
    run: { page: 'window_close' },
  },
  {
    name: 'window_list',
    title: 'The open windows',
    description: 'Returns { windows }: the windows agents have opened that are still there, with their ids and titles. The player can close one at any time.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'window_list' },
  },
  {
    name: 'world_build',
    title: 'Put ready-made objects into the room',
    description: 'Builds objects from prototypes: tables, balls, blocks, towers, dominoes, skittle pins, lamps and signs, each sized and weighted to be picked up and thrown. Call it without code first: it returns { help } with the language and examples. With code it returns { built, problems }: built names the entity ids of each thing, and world_update and world_remove work on them as on any other. Building a name that exists sets that thing up anew, which is how to stand a knocked-over tower up again. Faster and steadier than many world_spawn calls. Players move what you build by a gizmo, never its parts: give Scene a set name, Scene([...], "name"), when the things belong together.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', minLength: 1, maxLength: 16000, description: 'The program in openui-lang: root = Scene([...]).' } },
      additionalProperties: false,
    },
    run: { page: 'world_build' },
  },
];
