/**
 * Panels pulled off the wrist (or the agent's panel pulled off its place) that stand in the room. Each is
 * one of the player's screens whose picture is the panel, so it is moved, resized, shown to the friend and
 * remembered as any screen is. Only its owner can press it; the friend sees the picture.
 */
import type { LocalScreens } from './localScreens.ts';
import type { Placement } from './layout.ts';

/** A wrist menu view, or `hosted`: the panel the player's hosted agent wrote. */
export type PanelView = string;

/** What draws a panel and takes what is done to it. */
export interface PanelSource {
  title: string;
  /** What the panel is a picture of: all of it, or `area`. */
  canvas: HTMLCanvasElement;
  area?: { x: number; y: number; w: number; h: number };
  /** Paints `canvas` if something changed; true when it did. */
  render(): boolean;
  /** `u`,`v` from the top left of the panel; null: nothing points at it. */
  point(at: { u: number; v: number } | null): void;
  down(): void;
  up(): void;
  scroll?(dy: number): void;
  dispose(): void;
}

export interface PinnedPanelsDeps {
  screens: LocalScreens;
  /** The screens changed: put them in the room and tell the friend. */
  changed: () => void;
  /** Null for a view this build does not have. */
  source: (view: PanelView) => PanelSource | null;
  /** Whether a still panel should periodically repaint for a connected viewer. Defaults to true. */
  needsKeepalive?: (id: string) => boolean;
  read: () => string;
  store: (value: string) => void;
}

/** How wide a panel is when it is pulled off: the wrist menu and its drawers keep one size of text. */
export const panelWidth = (view: PanelView): number => (view === 'menu' ? 0.56 : view === 'hosted' ? 0.8 : 0.42);
/** A still picture is painted again this often: a friend who joins needs a frame. */
const REPAINT_MS = 500;

export const panelScreenId = (view: PanelView): string => `w-${view}`;

export function createPinnedPanels(deps: PinnedPanelsDeps) {
  const open = new Map<string, { view: PanelView; source: PanelSource; canvas: HTMLCanvasElement; paintedMs: number }>();

  const remember = (): void => deps.store(JSON.stringify([...open.values()].map((p) => p.view)));

  function paint(panel: { source: PanelSource; canvas: HTMLCanvasElement }): void {
    const { source, canvas } = panel;
    const { x, y, w, h } = source.area ?? { x: 0, y: 0, w: source.canvas.width, h: source.canvas.height };
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // Video has no transparency: the panel's clear corners would come out black.
    ctx.fillStyle = '#0a121e';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(source.canvas, x, y, w, h, 0, 0, w, h);
  }

  /** Stands `view` in the room; `placement` null: where it last stood. Returns its screen's id, or null. */
  function pin(view: PanelView, placement: Placement | null): string | null {
    const id = panelScreenId(view);
    if (open.has(id)) {
      if (placement) deps.screens.place(id, placement, true);
      deps.changed();
      return id;
    }
    if (deps.screens.full) return null;
    const source = deps.source(view);
    if (!source) return null;
    const canvas = document.createElement('canvas');
    const panel = { view, source, canvas, paintedMs: 0 };
    source.render();
    paint(panel);
    const stream = canvas.captureStream?.();
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track) {
      source.dispose();
      return null;
    }
    track.contentHint = 'text';
    if (placement) deps.screens.place(id, placement, true);
    const stop = (): void => {
      const gone = open.get(id);
      if (!gone) return;
      open.delete(id);
      gone.source.dispose();
      track.stop();
      // Pulled off again, it is private until the player says otherwise.
      deps.screens.forget(id);
      remember();
    };
    open.set(id, panel);
    deps.screens.add({ id, stream, track, width: canvas.width, height: canvas.height, label: source.title, stop, panel: true });
    // Capturing starts with the next painting.
    paint(panel);
    remember();
    deps.changed();
    return id;
  }

  const of = (id: string) => open.get(id);

  return {
    pin,
    has: (id: string): boolean => open.has(id),
    get any(): boolean {
      return open.size > 0;
    },
    /** Puts back those that stood in the room last time. */
    restore(): void {
      let views: unknown;
      try {
        views = JSON.parse(deps.read());
      } catch {
        return;
      }
      if (Array.isArray(views)) for (const view of views) if (typeof view === 'string') pin(view, null);
    },
    /** Call once a frame. */
    update(nowMs: number): void {
      for (const [id, panel] of open) {
        const keepalive = (deps.needsKeepalive?.(id) ?? true) && nowMs - panel.paintedMs >= REPAINT_MS;
        if (!panel.source.render() && !keepalive) continue;
        panel.paintedMs = nowMs;
        paint(panel);
      }
    },
    /** Repaints one open panel (or all of them) so a newly joined or toggled viewer gets a frame right away. */
    repaint(id?: string): void {
      const targets = id === undefined ? open.values() : open.has(id) ? [open.get(id)!] : [];
      for (const panel of targets) {
        panel.paintedMs = 0;
        paint(panel);
      }
    },
    /** The pointer is on the panel `id` at `u`,`v`, or on none of them. */
    point(id: string | null, u = 0, v = 0): void {
      for (const [other, panel] of open) panel.source.point(other === id ? { u, v } : null);
    },
    button(id: string, u: number, v: number, down: boolean): void {
      const source = of(id)?.source;
      if (!source) return;
      source.point({ u, v });
      if (down) source.down();
      else source.up();
    },
    scroll(id: string, dy: number): void {
      of(id)?.source.scroll?.(dy);
    },
    /** For a build that takes over: the next one draws them again. */
    dispose(): void {
      for (const [id, panel] of open) {
        panel.source.dispose();
        deps.screens.remove(id)?.track.stop();
      }
      open.clear();
    },
  };
}

export type PinnedPanels = ReturnType<typeof createPinnedPanels>;
