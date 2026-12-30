/** How the page stands with the lobby bridge that runs the player's personas. */
import type { MenuState } from './types.ts';

/** In words, for the switch for personas. */
export function agentStatusText({ on, paired, link, count }: MenuState['agent']): string {
  if (!paired) return 'Not paired yet: pair it on the web page';
  if (!on) return 'Off. Press to connect your personas';
  if (link === 'unauthorized') return 'Wrong pairing token: pair again on the web page';
  if (link === 'unreachable') return 'Bridge not reachable on this PC';
  if (link !== 'connected') return 'Connecting to your bridge…';
  return count === 0 ? 'Connected. No program has joined by itself' : `Connected, ${count} visiting`;
}
