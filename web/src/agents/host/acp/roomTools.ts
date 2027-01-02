/** The room as an agent's tools name it, and what of it runs unasked. Imports nothing, so that anything may. */

/** The name of the room's MCP server, as an agent is given it. */
export const ROOM_SERVER = 'vr-lobby';

/**
 * The room's tools that the hosted agent uses without the player being asked: they change the room and
 * the panel, which is what the agent is there for, and the page checks every argument. Not among them is
 * `asset_upload`, which reads a file of the player's and can show it to their friend, `picture_frame` and
 * `picture_send`, which show a picture that may have a screen or window in it that only the player sees,
 * `file_share`, which gives the friend a file of the player's, `file_list`, which can take one back,
 * `behavior_save` and `behavior_remove`, which change what other agents load later, or the `puppet_*`
 * tools that act, which a woken agent could use on the players. A new tool is asked about until it is
 * listed here. `rules_load` with a `path` reads a file too, and is asked about (`readsFile`).
 */
export const UNASKED_ROOM_TOOLS: readonly string[] = [
  'world_spawn',
  'world_update',
  'world_remove',
  'world_get',
  'world_set_physics',
  'world_get_events',
  'room_list',
  'room_go',
  'asset_list',
  'world_play_sound',
  'chat_say',
  // Walks its own body up to another persona and speaks; how long they go on is limited (personaTalk.ts).
  'conversation_start',
  'conversation_say',
  // Its own voice and nothing else.
  'voice_set',
  'picture_take',
  'picture_get',
  'rules_load',
  'rules_unload',
  'rules_list',
  'help_read',
  'window_show',
  'window_patch',
  'window_close',
  'window_list',
  'world_build',
  'puppet_list',
  'puppet_sense',
  'behavior_list',
  // Its own notes, which its player can read and delete, and its own wake-ups; setting one is asked.
  'memory_list',
  'memory_read',
  'memory_save',
  'memory_remove',
  'history_read',
  'wake_list',
  'wake_cancel',
  'panel_get',
  'panel_set',
  'panel_patch',
  'panel_set_state',
  'panel_clear',
  'panel_help',
  'panel_take_picture',
  // The assistant reads its player's settings; changing one is asked.
  'settings_get',
];

/** Whether a call of a room tool names a file of the player's computer, whose text goes into the room. */
export const readsFile = (args: unknown): boolean =>
  typeof args === 'object' && args !== null && (args as { path?: unknown }).path !== undefined;
