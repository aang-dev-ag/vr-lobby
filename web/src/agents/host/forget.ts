/**
 * Deleting instances for good: everything that is filed under their conversations goes with them
 * (`onSuccessor` in hosts.ts has the same list for what is carried over). What was built in the room,
 * the saved behaviors, the approvals and what the player set for their agents belong to no instance.
 */
import { debugEvent } from '../../diag/debugLog.ts';
import { forgetBodyPlaces } from '../body/bodyPlaces.ts';
import { forgetActivity } from './acp/setup.ts';
import type { MinimalAcpHost } from './acp/hostContract.ts';
import type { AgentUiPanels } from '../../agentUi/host/runtime.ts';
import type { RoomMcp } from './mcp/roomMcp.ts';
import type { ThreadWatcher } from './t3/watcher.ts';
import type { ProactiveWakeHub } from './wakeHub.ts';

export interface ForgetDeps {
  acp: MinimalAcpHost;
  mcp: Pick<RoomMcp, 'memory' | 'wakes' | 'pictures' | 'hub'>;
  threads: Pick<ThreadWatcher, 'unwatch'>;
  /** The conversations that watch a thread. */
  watching: () => readonly string[];
  agentUi: Pick<AgentUiPanels, 'forget'>;
  wakeHub: Pick<ProactiveWakeHub, 'clear'> | null;
}

/** Without `only`, every conversation there is. */
export function forgetConvos({ acp, mcp, threads, watching, agentUi, wakeHub }: ForgetDeps, only?: string): void {
  const all = only === undefined;
  // Those without a record too, of which something may still be kept.
  const left = all ? [...mcp.memory.all().map((m) => m.convo), ...mcp.wakes.all().map((w) => w.convo), ...watching()] : [];
  const { keys, places } = acp.forget(only);
  debugEvent(all ? 'persona.reset' : 'persona.delete', { convos: all ? keys : [only] });
  for (const convo of new Set([...keys, ...left, ...(all ? [] : [only])])) {
    mcp.wakes.dropConvo(convo);
    threads.unwatch(convo);
    wakeHub?.clear(convo);
    mcp.pictures.dropOwner(`convo:${convo}`);
    agentUi.forget(convo);
  }
  mcp.memory.forget(only);
  mcp.hub.chat.forget(only);
  forgetBodyPlaces(places);
  void forgetActivity(only).catch((error: unknown) => console.warn('[vr-lobby] the activity log could not be cleared', error));
}
