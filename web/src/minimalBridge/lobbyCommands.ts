/**
 * What the player says to the lobby itself (voiceCommands.ts), carried out. One that means nothing at the
 * moment is left to the agent, as ordinary words.
 */
import type { SessionInfo } from '../world/agentChat.ts';
import type { MinimalAcpHost } from './acp/slots.ts';
import type { AgentUiPanels } from './agentUi/runtime.ts';
import { readVoiceCommand, type VoiceCommand } from './voiceCommands.ts';

export interface LobbyCommandsOptions {
  acp: MinimalAcpHost;
  agentUi: Pick<AgentUiPanels, 'agentChange' | 'resolveChange'>;
  stopSpeaking: () => void;
  /** A word of the lobby's to the player. */
  note: (text: string) => void;
}

/** What came of a command, or null when `text` is none that applies now. */
export type RunCommand = (text: string) => string | null;

/** So many conversations are read out. */
const LISTED = 9;

export function createLobbyCommands({ acp, agentUi, stopSpeaking, note }: LobbyCommandsOptions): RunCommand {
  /** The list that was read out last: a number means a place in it. */
  let spoken: readonly SessionInfo[] = [];

  const openNumbered = (number: number): string | null => {
    const sessions = acp.sessions;
    if (!sessions) return null;
    const list = spoken.length ? spoken : sessions.sessions;
    const chosen = list[number - 1];
    if (!chosen || !acp.openSession(chosen.id)) {
      note(`There is no conversation ${number}.`);
      return 'no such conversation';
    }
    return `opened “${chosen.title || 'New conversation'}”`;
  };

  const conversation = (command: VoiceCommand): string | null => {
    if (command.action === 'conversation.open') return openNumbered(command.number);
    if (command.action === 'conversation.new') return acp.openSession(null) ? 'new conversation' : null;
    const rows = acp.sessions?.sessions.slice(0, LISTED) ?? [];
    if (rows.length === 0) return null;
    spoken = rows;
    note(rows.map((s, i) => `${i + 1}. ${(s.title || 'New conversation').slice(0, 40)}`).join(' · '));
    return 'listed the conversations';
  };

  const agent = (action: 'agent.stop' | 'agent.pause' | 'agent.resume'): string | null => {
    const hosted = acp.hostedAgent;
    if (!hosted) return null;
    const working = hosted.status === 'working' || hosted.status === 'waiting-permission';
    if (action === 'agent.stop') {
      if (!working || !acp.cancelAgent()) return null;
      stopSpeaking();
      return 'stopped';
    }
    if (action === 'agent.pause') {
      if (!working || hosted.paused || !acp.stopConvo()) return null;
      stopSpeaking();
      return 'paused';
    }
    const down = hosted.status === 'stopped' || hosted.status === 'error';
    return (hosted.paused || down) && acp.resumeConvo() ? 'resumed' : null;
  };

  const carryOut = (command: VoiceCommand): string | null => {
    switch (command.action) {
      case 'speech.stop':
        stopSpeaking();
        return 'quiet';
      case 'auto_approve.on':
        // The agent host still asks to have it confirmed.
        return acp.hostedAgent && !acp.hostedAgent.auto_approve && acp.setAutoApprove({ on: true }) ? 'auto-approve asked for' : null;
      case 'auto_approve.off':
        return acp.hostedAgent?.auto_approve && acp.setAutoApprove({ on: false }) ? 'auto-approve off' : null;
      case 'conversation.new':
      case 'conversation.list':
      case 'conversation.open':
        return conversation(command);
      case 'agent.stop':
      case 'agent.pause':
      case 'agent.resume':
        return agent(command.action);
      case 'change.keep':
      case 'change.undo': {
        const action = command.action === 'change.keep' ? 'keep' : 'undo';
        return agentUi.agentChange && agentUi.resolveChange(action) ? (action === 'keep' ? 'kept' : 'undone') : null;
      }
    }
  };

  return (text) => {
    const command = readVoiceCommand(text);
    return command ? carryOut(command) : null;
  };
}
