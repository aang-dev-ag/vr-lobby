import { vi } from 'vitest';
import { layoutElements, type Hit, type Layout } from '../ui/layout.ts';
import type { Measure } from '../ui/text.ts';
import type { UiWindow, WindowPart } from '../ui/window.ts';
import { AgentPanel } from './agentPanel.ts';
import { PANEL_PX, panelContent, type ContentInput, type PanelActs } from './panelContent.ts';
import type { PanelCallbacks } from './panelModel.ts';
import { readPanel, type PanelState } from './types.ts';

/** Every character half as wide as it is tall: enough to test where things go. */
export const measure: Measure = (text, style) => text.length * style.size * 0.5;

/** A panel of one widget `w` with this root, as the bridge would send it. */
export function panelOf(root: unknown, extra: Record<string, unknown> = {}): unknown {
  return { version: 1, revision: 1, title: 't', layout: { rows: [['w']] }, widgets: [{ id: 'w', root }], ...extra };
}

export const NO_ACTS: PanelActs = { host: () => {}, press: () => {}, toggle: () => {}, slide: () => {}, slid: () => {} };

export function contentOf(raw: unknown, state: PanelState = {}, extra: Partial<ContentInput> = {}) {
  return panelContent({ panel: readPanel(raw), revision: 1, state, agent: null, change: null, errors: [], ...extra }, measure, NO_ACTS);
}

/** The agent's widgets as they are laid out in the window, from 0,0 of its content. */
export function lay(raw: unknown, state: PanelState = {}): Layout {
  return layoutElements(contentOf(raw, state).children, PANEL_PX - 72, measure);
}

/** A canvas context that writes down what is done to it. */
export function recorder(): { ctx: CanvasRenderingContext2D; calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const props: Record<string, unknown> = {};
  const ctx = new Proxy(
    {},
    {
      get: (_t, name: string) =>
        name === 'measureText'
          ? (text: string) => ({ width: text.length * 10 })
          : name in props
            ? props[name]
            : (...args: unknown[]) => void calls.push([name, ...args]),
      set: (_t, name: string, value) => {
        props[name] = value;
        calls.push([`set ${name}`, value]);
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

/** The window's own parts, which a test may look at. */
interface Inside {
  layout: Layout;
  foot: Layout;
  ask: Layout | null;
  frame: { bar: Array<{ button: { id: string } }>; chips: Array<{ button: { id: string } }> };
  draw(ctx: CanvasRenderingContext2D): void;
}

/**
 * A panel with its window, driven as a pointer drives it. A control is named as `node:<widget>/<id>` or
 * `host:<what it does>`; only what really answers at its own middle counts as being there.
 */
export async function harness(panel?: unknown, state?: unknown) {
  const calls = {
    onInput: vi.fn<PanelCallbacks['onInput']>(),
    onCancel: vi.fn<PanelCallbacks['onCancel']>(),
    onResume: vi.fn<NonNullable<PanelCallbacks['onResume']>>(),
    onRestart: vi.fn<PanelCallbacks['onRestart']>(),
    onPermission: vi.fn<PanelCallbacks['onPermission']>(),
    onChangeAction: vi.fn<PanelCallbacks['onChangeAction']>(),
    onAutoApprove: vi.fn<PanelCallbacks['onAutoApprove']>(),
    onClose: vi.fn<PanelCallbacks['onClose']>(),
    onOpenSession: vi.fn<PanelCallbacks['onOpenSession']>(),
    onArchiveSession: vi.fn<PanelCallbacks['onArchiveSession']>(),
    onSelectProvider: vi.fn<NonNullable<PanelCallbacks['onSelectProvider']>>(),
    onSetConfig: vi.fn<NonNullable<PanelCallbacks['onSetConfig']>>(),
  };
  const ui = new AgentPanel(calls);
  await ui.load();
  const { model } = ui;
  if (panel !== undefined) model.applyUi({ panel, state, errors: [] });
  const window = (): UiWindow => (ui as unknown as { window: UiWindow }).window;
  /** The window as the model has it now. */
  const inside = (): Inside => {
    ui.scroll(0);
    return window() as unknown as Inside;
  };

  const all = (): WindowPart[] => {
    const w = inside();
    const keyed = (hits: readonly Hit[] | undefined): WindowPart[] => (hits ?? []).flatMap((h) => (h.key === undefined ? [] : [`key:${h.key}` as const]));
    return [
      'close',
      ...w.frame.bar.map((b) => `bar:${b.button.id}` as const),
      ...w.frame.chips.map((b) => `chip:${b.button.id}` as const),
      ...keyed(w.ask?.hits),
      ...keyed(w.layout.hits),
      ...keyed(w.foot.hits),
    ];
  };
  const named = (part: WindowPart): string => {
    const s = String(part);
    if (s === 'close') return 'host:close';
    const bare = s.slice(s.indexOf(':') + 1).split(' ')[0]!;
    if (s.startsWith('bar:')) return `host:${bare}`;
    if (s.startsWith('chip:')) return bare === 'auto' ? 'host:auto-approve' : bare === 'plus' ? 'host:session:plus' : `host:${bare}`;
    const node = /^key:(?:node|slider):\d+:([^:]+)/.exec(s);
    if (node) return `node:${node[1]}`;
    const host = s.slice('key:host:'.length);
    if (host.startsWith('confirm:')) return `host:confirm:${host.split(':').at(-1)}`;
    if (host.startsWith('permission:')) return `host:permission:${host.split(':').slice(2).join(':')}`;
    return `host:${/^(cancel-permission|keep|undo)(?=:)/.exec(host)?.[1] ?? host}`;
  };
  /** The middle of a control, on the canvas, if the pointer finds it there. */
  const middle = (part: WindowPart): { x: number; y: number } | null => {
    const r = window().rectOf(part);
    if (!r) return null;
    const x = r.x + r.w / 2;
    const y = r.y + r.h / 2;
    return window().partUnder(x, y) === part ? { x, y } : null;
  };
  const keys = (): string[] => all().filter((p) => middle(p) !== null).map(named);
  const part = (name: string): WindowPart => {
    const found = all().find((p) => named(p) === name && middle(p) !== null);
    if (found === undefined) throw new Error(`no control ${name} among ${keys().join(' ')}`);
    return found;
  };
  /** `u`,`v` of a control, `fx` of the way across it. */
  const uv = (name: string, fx = 0.5): [number, number] => {
    const r = window().rectOf(part(name))!;
    return [(r.x + r.w * fx) / window().size.widthPx, (r.y + r.h / 2) / window().heightPx];
  };
  const move = (u: number, v: number): void => ui.aimUv({ x: u, y: 1 - v });
  const down = (name: string, fx = 0.5): void => {
    move(...uv(name, fx));
    ui.press();
  };
  const click = (name: string): void => {
    down(name);
    ui.release();
  };
  /** Every string that is painted. */
  const texts = (): string[] => {
    const { ctx, calls: done } = recorder();
    inside().draw(ctx);
    return done.filter((c) => c[0] === 'fillText').map((c) => String(c[1]));
  };
  const shown = (text: string): boolean => texts().includes(text);
  /** The window says a question is up. */
  const modal = (): boolean => inside().ask !== null;
  return { ui, model, calls, window, inside, keys, part, uv, move, down, click, texts, shown, modal };
}
