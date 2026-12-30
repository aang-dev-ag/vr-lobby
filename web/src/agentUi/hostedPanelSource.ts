/** The panel the hosted agent wrote, as a source for one that is pulled into the room (screen/pinnedPanels.ts). */
import type { PanelSource } from '../screen/pinnedPanels.ts';
import type { AgentPanel } from './agentPanel.ts';

export function hostedPanelSource(aiPanel: AgentPanel): PanelSource | null {
  const canvas = aiPanel.flatCanvas;
  if (!canvas) return null;
  aiPanel.mirrored = true;
  let painted = -1;
  let aimed = false;
  return {
    title: 'Agent panel',
    canvas,
    render: () => {
      aiPanel.update();
      const changed = painted !== aiPanel.paints;
      painted = aiPanel.paints;
      return changed;
    },
    point: (at) => {
      // Only its own pointer is taken off: the page may have one on the same panel.
      if (at) aiPanel.aimUv({ x: at.u, y: 1 - at.v });
      else if (aimed) aiPanel.clearAim();
      aimed = at !== null;
    },
    down: () => void aiPanel.press(),
    up: () => aiPanel.release(),
    scroll: (dy) => aiPanel.scroll(dy * 100),
    guest: (input) => aiPanel.guest(input),
    dispose: () => (aiPanel.mirrored = false),
  };
}
