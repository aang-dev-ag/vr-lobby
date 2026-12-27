import { layoutPanel, type LayoutInput, type Measure, type PanelLayout } from './layout.ts';
import { readPanel, type PanelState } from './types.ts';

/** Every character half as wide as it is tall: enough to test where things go. */
export const measure: Measure = (text, style) => text.length * style.size * 0.5;

/** A panel of one widget `w` with this root, as the bridge would send it. */
export function panelOf(root: unknown, extra: Record<string, unknown> = {}): unknown {
  return { version: 1, revision: 1, title: 't', layout: { rows: [['w']] }, widgets: [{ id: 'w', root }], ...extra };
}

export function lay(raw: unknown, state: PanelState = {}, extra: Partial<LayoutInput> = {}): PanelLayout {
  return layoutPanel({ panel: readPanel(raw), state, agent: null, change: null, errors: [], scrollY: 0, ...extra }, measure);
}

/** Where the one widget of `panelOf` puts its root: inside the card. */
export const INNER = { x: 52, y: 184, w: 920 };
