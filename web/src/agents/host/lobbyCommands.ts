/**
 * What the player says to the lobby itself (voiceCommands.ts), carried out. One that means nothing at the
 * moment is left to the agent, as ordinary words.
 */
import type { MinimalAcpHost } from './acp/hostContract.ts';
import type { AgentUiPanels } from '../../agentUi/host/runtime.ts';
import { readVoiceCommand, type VoiceCommand } from '../../speech/voiceCommands.ts';

export interface LobbyCommandsOptions {
  acp: MinimalAcpHost;
  agentUi: Pick<AgentUiPanels, 'agentChange' | 'resolveChange'>;
  stopSpeaking: () => void;
}

/** What came of a command, or null when `text` is none that applies now. */
export type RunCommand = (text: string) => string | null;

export function createLobbyCommands({ acp, agentUi, stopSpeaking }: LobbyCommandsOptions): RunCommand {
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
      case 'permissions.auto':
        // The agent's own `auto` mode, where it has one: confirmed on its window like any mode chosen there.
        return acp.hostedAgent && acp.setPermissionMode({ on: true }) ? 'permissions: auto mode asked for' : null;
      case 'permissions.ask':
        return acp.anyUnasked && acp.setPermissionMode({ on: false }) ? 'permissions: every agent asks again' : null;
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
