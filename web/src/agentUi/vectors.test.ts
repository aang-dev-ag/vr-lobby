import { describe, expect, it } from 'vitest';
import { MIN_HIT, layoutPanel } from './layout.ts';
import { measure } from './testHelpers.testhelper.ts';
import { cleanText, formatValue, readPanel, readState, type PanelDoc, type PanelNode } from './types.ts';

// The vectors the bridge's tests load too. They are written by the bridge's side; until the file is
// there, this suite is skipped. Only tests read from protocol/: the page does not.
const found = import.meta.glob<Record<string, unknown>>('../../../protocol/agent-ui-vectors.json', { eager: true, import: 'default' });
const vectors = Object.values(found)[0];

/** Every panel document anywhere in the vectors: an object of version 1 with widgets. */
function panelsIn(value: unknown, out: Array<{ panel: unknown; state: unknown }>, state: unknown = undefined, depth = 0): void {
  if (typeof value !== 'object' || value === null || depth > 8) return;
  if (Array.isArray(value)) {
    for (const item of value) panelsIn(item, out, state, depth + 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (obj.version === 1 && Array.isArray(obj.widgets)) {
    out.push({ panel: obj, state });
    return;
  }
  const near = typeof obj.state === 'object' && obj.state !== null ? obj.state : state;
  for (const key in obj) panelsIn(obj[key], out, near, depth + 1);
}

function controls(node: PanelNode, out: string[]): string[] {
  if (node.type === 'button' || node.type === 'toggle' || node.type === 'slider') out.push(node.id);
  if ('children' in node) for (const child of node.children) controls(child, out);
  return out;
}

describe.skipIf(!vectors)('protocol/agent-ui-vectors.json', () => {
  it('formats values as the bridge does', () => {
    const formats = (vectors!.formats ?? []) as Array<{ format?: string; value?: unknown; text: string }>;
    expect(formats.length).toBeGreaterThan(0);
    for (const { format, value, text } of formats) {
      expect(formatValue(value, format), `${format} of ${JSON.stringify(value)}`).toBe(text);
    }
  });

  it('cleans text as the bridge does', () => {
    const cases = (vectors!.sanitize ?? []) as Array<{ in: string; out: string; keep_newlines?: boolean }>;
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) expect(cleanText(c.in, 500, c.keep_newlines === true), JSON.stringify(c.in)).toBe(c.out);
  });

  it('keeps every node of a widget the bridge takes for valid', () => {
    const widgets = (vectors!.widgets ?? []) as Array<{ name: string; valid: boolean; normalized?: { id: string; root: unknown } }>;
    const size = (node: unknown): number => {
      const kids = (node as { children?: unknown[] }).children;
      return 1 + (Array.isArray(kids) ? kids.reduce((n: number, k) => n + size(k), 0) : 0);
    };
    let checked = 0;
    for (const w of widgets) {
      if (!w.valid || !w.normalized) continue;
      const doc = readPanel({ version: 1, widgets: [w.normalized] });
      expect(doc, w.name).not.toBeNull();
      expect(size(doc!.widgets[0].root), w.name).toBe(size(w.normalized.root));
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('lays out every composed panel, with a region of 64 px or more for every control', () => {
    const found: Array<{ panel: unknown; state: unknown }> = [];
    panelsIn(vectors!.compose, found);
    expect(found.length).toBeGreaterThan(0);
    for (const { panel, state } of found) {
      const doc: PanelDoc | null = readPanel(panel);
      expect(doc, JSON.stringify(panel).slice(0, 200)).not.toBeNull();
      // A document the bridge composed is one the client keeps whole.
      const sent = panel as { title: string; layout: PanelDoc['layout']; widgets: Array<{ id: string }> };
      expect(doc!.widgets.map((w) => w.id)).toEqual(sent.widgets.map((w) => w.id));
      expect(doc!.title).toBe(sent.title);
      expect(doc!.layout).toEqual(sent.layout);
      const input = { panel: doc, state: readState(state), agent: null, change: null, errors: [] };
      const top = layoutPanel({ ...input, scrollY: 0 }, measure);
      const seen = new Set<string>();
      // Step through the whole height: every control comes into the viewport somewhere.
      for (let scrollY = 0; ; scrollY += 200) {
        const l = layoutPanel({ ...input, scrollY }, measure);
        for (const hit of l.hits) {
          if (hit.kind !== 'node') continue;
          seen.add(hit.key);
          expect(hit.rect.w, hit.key).toBeGreaterThanOrEqual(MIN_HIT);
          expect(hit.rect.h, hit.key).toBeGreaterThanOrEqual(MIN_HIT);
        }
        if (scrollY >= top.maxScrollY) break;
      }
      for (const widget of doc!.widgets) {
        for (const id of controls(widget.root, [])) expect(seen.has(`node:${widget.id}/${id}`), `${widget.id}/${id}`).toBe(true);
      }
    }
  });
});
