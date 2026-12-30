import { canRestart } from '../agentUi/hostedView.ts';
import { HOSTED_AGENT_ID, agentActivity } from './agentChat.ts';
import type { AgentLink, AgentLinkState } from './agentLink.ts';

/** What the page says of the connection to the player's lobby bridge. */
export function agentLinkText(state: AgentLinkState, link: Pick<AgentLink, 'agents' | 'agentList' | 'hostedAgent' | 'personasOnly'>, origin: string): string {
    if (link.personasOnly) {
      if (state === 'off') return 'Off. Paired and ready: turn the bridge on to bring your personas into the room.';
      if (state === 'connected') {
        const guests = link.agentList.filter((a) => a.id !== HOSTED_AGENT_ID);
        return guests.length === 0 ? 'Connected to your bridge.' : `Connected to your bridge. Guests: ${guests.map((a) => `${a.name} (${agentActivity(a)})`).join(', ')}.`;
      }
    }
    switch (state) {
      case 'off':
        return 'Off. Paired and ready: turn the agent on to let it into the room.';
      case 'connecting':
        return 'Connecting to the bridge on this PC… If your browser asks for local network access, allow it.';
      case 'connected': {
        const n = link.agents;
        if (n === 0) return 'Connected to the bridge, but no agent has joined it yet. Add the bridge to your agent as an MCP server.';
        const names = link.agentList.map((a) => `${a.name} (${agentActivity(a, link.hostedAgent?.status)})`).join(', ');
        // Nobody would take a request.
        const next = n === 1 && link.hostedAgent && canRestart(link.hostedAgent) ? 'Restart it below.' : 'Ask for something below.';
        return `Connected with ${n} agent${n === 1 ? '' : 's'}${names ? `: ${names}` : ''}. ${next}`;
      }
      case 'unauthorized':
        return 'Wrong pairing token. Paste the link or token the bridge gives now; the page then connects by itself.';
      case 'unreachable':
        return (
          'Bridge not reachable. Check that an up-to-date bridge is running on this PC, that it lists ' +
          `${origin} in server.origins (or node.origins for the legacy bridge), and that your browser may use the local network.`
        );
    }
  }
