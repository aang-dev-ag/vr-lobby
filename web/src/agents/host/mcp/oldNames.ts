/**
 * The agents' tools by the names they had until 2027-01: a session that began with the page before goes on calling
 * them, and personas, notes and instructions that players and agents wrote name them. A call is carried out as the
 * tool that took its place, and a text is told with the new name in it; what is stored stays as it was written.
 * To be taken out with the next change of names (docs/TOOL-NAMES.md).
 */
type Args = Record<string, unknown>;

interface Successor {
  name: string;
  /** What the new tool has to be given for the same. */
  args?: (args: Args) => Args;
  /** How a text names it, where the name alone would not say enough. */
  words?: string;
}

export const OLD_TOOLS: Readonly<Record<string, Successor>> = {
  lobby_next_request: { name: 'chat_next' },
  lobby_say: { name: 'chat_say' },
  lobby_voice: { name: 'voice_set' },
  puppet_volume: { name: 'voice_set' },
  lobby_set_name: { name: 'agent_set_name' },
  lobby_task: { name: 'agent_set_task' },
  lobby_lead: { name: 'agent_set_lead' },
  lobby_screenshot: { name: 'picture_take' },
  lobby_get_picture: { name: 'picture_get' },
  lobby_debug: { name: 'debug_get' },
  photo_frame: { name: 'picture_frame' },
  photo_send: { name: 'picture_send' },
  world_clear: { name: 'world_remove', args: () => ({ all: true }), words: 'world_remove (all: true)' },
  world_events: { name: 'world_get_events' },
  world_upload_asset: { name: 'asset_upload' },
  world_assets: { name: 'asset_list' },
  window_help: { name: 'help_read', args: () => ({ topic: 'windows' }), words: 'help_read (topic "windows")' },
  ui_get: { name: 'panel_get' },
  ui_state_get: { name: 'panel_get', args: () => ({}) },
  ui_set: { name: 'panel_set' },
  ui_patch: { name: 'panel_patch' },
  ui_state_set: { name: 'panel_set_state' },
  ui_clear: { name: 'panel_clear' },
  ui_recipes: { name: 'panel_help' },
  ui_screenshot: { name: 'panel_take_picture' },
  memory_delete: { name: 'memory_remove' },
  thread_watches: { name: 'thread_list' },
  persona_say: {
    name: 'conversation_start',
    args: ({ to, text }) => (to === undefined ? {} : { with: to, text, walk: true }),
    words: 'conversation_start and conversation_say',
  },
};

const successor = (name: string): Successor | undefined => (Object.hasOwn(OLD_TOOLS, name) ? OLD_TOOLS[name] : undefined);

/** The tool that `name` is now; itself where it is none of the old ones. */
export const currentTool = (name: string): string => successor(name)?.name ?? name;

export function currentCall(name: string, args: Args): { name: string; args: Args } {
  const now = successor(name);
  return now ? { name: now.name, args: now.args?.(args) ?? args } : { name, args };
}

const NAMED = new RegExp(`\\b(?:${Object.keys(OLD_TOOLS).join('|')})\\b|\\bui_\\*`, 'g');

/** A text that a player or an agent wrote, with the tools called what they are called now. */
export const withCurrentTools = (text: string): string =>
  text.replace(NAMED, (name) => {
    const now = successor(name);
    return now ? (now.words ?? now.name) : 'panel_*';
  });
