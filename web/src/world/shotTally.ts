/** What the agent has looked at, counted and told to the player on the page. */
import type { CaptureView } from '../scene/captureTypes.ts';

export function createShotTally(element: HTMLElement, gone: () => boolean) {
  const shots = { count: 0, panelCount: 0, lastAt: null as string | null, view: null as CaptureView | null, drawMs: 0, encodeMs: 0 };
  const render = (): void => {
    if (gone()) return;
    const { count, panelCount, lastAt } = shots;
    const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);
    const parts: string[] = [];
    if (count) {
      parts.push(`Your agent took ${count} picture${count === 1 ? '' : 's'} of the room, last at ${new Date(lastAt!).toLocaleTimeString()}`);
    }
    if (panelCount) parts.push(`${count ? 'it' : 'Your agent'} looked at its panel ${times(panelCount)}`);
    element.textContent = parts.join(' · ');
    element.classList.toggle('hidden', parts.length === 0);
  };
  return {
    shots,
    room(view: CaptureView, drawMs: number, encodeMs: number): void {
      shots.count++;
      Object.assign(shots, { lastAt: new Date().toISOString(), view, drawMs, encodeMs });
      render();
    },
    panel(): void {
      shots.panelCount++;
      render();
    },
  };
}
