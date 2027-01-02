/**
 * The MCP server of the lobby page, put together: the stores, the hub of the agents, the room tools and
 * the ingress that the bridges' `mcp.*` frames go to. What else has tools (the agent's panel) adds
 * them with `host.addTools`.
 */
import type { AgentInfo, ChatMessage } from '../../agentChat.ts';
import type { FriendBehaviors } from '../../friendBehaviorTypes.ts';
import type { GamesFolder } from '../../../world/gamesFolderTypes.ts';
import type { McpIngressHost, McpSession, MinimalStorage } from '../../../minimalBridge/contracts.ts';
import { createBehaviorStore, type BehaviorStore } from './behaviors.ts';
import { openChatStore } from './chat.ts';
import { openMemoryStore, type MemoryStore } from './memory.ts';
import { openWakeStore, type WakeBoot, type WakeStore } from './wakes.ts';
import { HOSTED_INSTRUCTIONS, PULLING_INSTRUCTIONS } from './instructions.ts';
import { openPictureStore, type PictureStore } from './pictures.ts';
import { createMcpIngressHost, type McpIngressOptions } from './server.ts';
import { createLobbyHub, type LobbyHub, type LobbyHubOptions } from './sessions.ts';
import { createRoomTools, pictureOwner, type RoomToolsOptions } from './tools.ts';

export interface RoomMcpOptions
  extends Pick<RoomToolsOptions, 'page' | 'readFile' | 'readLarge' | 'aloud' | 'voice' | 'spoke' | 'mayMove' | 'sharePhoto'>,
    Pick<LobbyHubOptions, 'hosted' | 'control' | 'guests' | 'names' | 'now'>,
    Pick<McpIngressOptions, 'send' | 'allows' | 'serverVersion'> {
  storage: MinimalStorage;
  /** The behaviors saved on the friend's computer. */
  friendBehaviors?: FriendBehaviors | undefined;
  /** The games that are files on this player's computer, for their behaviors. */
  gamesFolder?: GamesFolder | undefined;
  onAgents?: (agents: AgentInfo[]) => void;
  /** Instead of `OWN_WAIT_MS`. */
  ownWaitMs?: number;
  onChatMessage?: (message: ChatMessage) => void;
  onChatHistory?: (history: readonly ChatMessage[]) => void;
  onError?: (error: unknown) => void;
  wakeBoot?: WakeBoot | undefined;
}

export interface RoomMcp {
  host: McpIngressHost;
  hub: LobbyHub;
  behaviors: BehaviorStore;
  pictures: PictureStore;
  memory: MemoryStore;
  wakes: WakeStore;
  dispose(): void;
}

/**
 * So long a tool call of a process the page started waits for its conversation to be in the room: after the page
 * was loaded again, those that stood there come back one after the other (acp/comeback.ts).
 */
export const OWN_WAIT_MS = 10_000;
const OWN_LOOK_MS = 50;
const NOT_IN_ROOM =
  'unavailable: you are not in the room. Your conversation was put away, or the page was loaded again and it has not come back. Stop here and wait until your player brings you back.';

export async function createRoomMcp(options: RoomMcpOptions): Promise<RoomMcp> {
  let disposed = false;
  const { storage, now, onError } = options;
  const shared = { storage, ...(now ? { now } : {}), ...(onError ? { onError } : {}) };
  const chat = await openChatStore({
    ...shared,
    ...(options.onChatMessage ? { onMessage: options.onChatMessage } : {}),
    ...(options.onChatHistory ? { onHistory: options.onChatHistory } : {}),
  });
  const pictures = await openPictureStore(shared);
  const behaviors = createBehaviorStore(storage, now, options.friendBehaviors, options.gamesFolder);
  const memory = await openMemoryStore(shared);
  const wakes = await openWakeStore({ ...shared, ...(options.wakeBoot ? { boot: options.wakeBoot } : {}) });
  const hub = createLobbyHub({
    chat,
    ...(now ? { now } : {}),
    ...(options.hosted ? { hosted: options.hosted } : {}),
    ...(options.control ? { control: options.control } : {}),
    ...(options.guests ? { guests: options.guests } : {}),
    ...(options.names ? { names: options.names } : {}),
    ...(options.onAgents ? { onAgents: options.onAgents } : {}),
    // A conversation outlives its sessions; an agent's pictures go with it.
    onClosed: (session: McpSession) => {
      if (!hub.isHosted(session)) pictures.dropOwner(pictureOwner(session, { id: '', name: '' }));
    },
  });
  /** Whether the conversation of a process the page started is in the room, by the time it has had to come back. */
  const conversationOf = async (session: McpSession): Promise<boolean> => {
    const until = Date.now() + (options.ownWaitMs ?? OWN_WAIT_MS);
    while (!hub.isHosted(session)) {
      if (disposed || Date.now() >= until) return false;
      await new Promise((resolve) => setTimeout(resolve, OWN_LOOK_MS));
    }
    return true;
  };
  const host = createMcpIngressHost({
    send: options.send,
    lifecycle: hub,
    instructions: (session) => (hub.isHosted(session) || session.tag !== undefined ? HOSTED_INSTRUCTIONS : PULLING_INSTRUCTIONS),
    ...(options.allows ? { allows: options.allows } : {}),
    // Nobody acts in the room unseen: whoever calls is there from now on, and has a puppet or is refused.
    // Naming itself is how a thread gets its own puppet back, so that call is let through as it is. Looking into how
    // the page behaves is not acting in the room.
    refuses: async (session, tool) => {
      if (tool === 'agent_set_name' || tool === 'debug_get') return null;
      // A process of the page's own acts as its conversation, which may still be on its way back into the room.
      if (session.tag !== undefined && !(await conversationOf(session))) return NOT_IN_ROOM;
      const { id, convo } = hub.caller(session, true);
      try {
        await options.page.run('agent_body', { by: id, ...(convo !== undefined ? { convo } : {}) });
        return null;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        return `${typeof code === 'string' ? code : 'internal'}: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    ...(options.serverVersion !== undefined ? { serverVersion: options.serverVersion } : {}),
  });
  host.addTools(
    createRoomTools({
      page: options.page,
      hub,
      behaviors,
      pictures,
      ...(options.readFile ? { readFile: options.readFile } : {}),
      ...(options.readLarge ? { readLarge: options.readLarge } : {}),
      ...(options.aloud ? { aloud: options.aloud } : {}),
      ...(options.voice ? { voice: options.voice } : {}),
      ...(options.spoke ? { spoke: options.spoke } : {}),
      ...(options.mayMove ? { mayMove: options.mayMove } : {}),
      ...(options.sharePhoto ? { sharePhoto: options.sharePhoto } : {}),
    }),
  );
  return {
    host,
    hub,
    behaviors,
    pictures,
    memory,
    wakes,
    dispose() {
      disposed = true;
      wakes.stop();
      host.dispose();
      hub.dispose();
    },
  };
}
