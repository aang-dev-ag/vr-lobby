/**
 * Panels pulled off the wrist (or the agent's panel pulled off its place) that stand in the room. Each is
 * one of the player's screens whose picture is the panel, so it is moved, resized, shown to the friend and
 * remembered as any screen is. A page of the wrist menu holds its player's own settings, screens and clipboard, so
 * only they press it; the friend sees the picture. The agent's panel they press too, as where it floated.
 */
import type { GuestInput } from '../ui/guest.ts';
import { Mirror, type Picture } from '../ui/mirror.ts';
import type { LocalScreens } from './localScreens.ts';
import type { Placement } from './layout.ts';
import type { ScreenCanvas } from './virtualScreen.ts';

/** A wrist menu view, or `hosted`: the panel the player's hosted agent wrote. */
export type PanelView = string;

/** What draws a panel and takes what is done to it. */
export interface PanelSource extends Picture {
  title: string;
  /** Paints `canvas` if something changed; true when it did. */
  render(): boolean;
  /** `u`,`v` from the top left of the panel; null: nothing points at it. */
  point(at: { u: number; v: number } | null): void;
  /** What the pointer is on, for a source that leaves lighting it to the GPU. */
  lit?: ScreenCanvas['lit'];
  down(): void;
  up(): void;
  scroll?(dy: number): void;
  /** The friend uses it. Absent: they only see it. */
  guest?(input: GuestInput): void;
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

/** How wide a panel is when it is pulled off: the wrist menu and its pages keep one size of text. */
const WIDTHS: Readonly<Record<string, number>> = { hosted: 0.8, menu_editor: 1.13 };
export const panelWidth = (view: PanelView): number => WIDTHS[view] ?? 0.56;

export const panelScreenId = (view: PanelView): string => `w-${view}`;

export function createPinnedPanels(deps: PinnedPanelsDeps) {
  const open = new Map<string, { view: PanelView; source: PanelSource; mirror: Mirror; paints: number; direct: boolean }>();

  const remember = (): void => deps.store(JSON.stringify([...open.values()].map((p) => p.view)));

  /** In the room the players are in, also when it stood in another. */
  function stand(id: string, placement: Placement): void {
    deps.screens.bring(id);
    deps.screens.place(id, placement, true);
  }

  /** Stands `view` in the room; `placement` null: where it last stood, in the room it was in. Returns its screen's id, or null. */
  function pin(view: PanelView, placement: Placement | null): string | null {
    const id = panelScreenId(view);
    if (open.has(id)) {
      if (placement) stand(id, placement);
      deps.changed();
      return id;
    }
    if (deps.screens.full) return null;
    const source = deps.source(view);
    if (!source) return null;
    source.render();
    const mirror = Mirror.of(source);
    if (!mirror) {
      source.dispose();
      return null;
    }
    const { stream, track } = mirror;
    if (placement) stand(id, placement);
    const stop = (): void => {
      const gone = open.get(id);
      if (!gone) return;
      open.delete(id);
      gone.source.dispose();
      gone.mirror.dispose();
      // Pulled off again, it is private until the player says otherwise.
      deps.screens.forget(id);
      remember();
    };
    // Here the panel's own canvas is shown: copying the mirror's video back costs a GPU readback each time. What
    // is drawn over the canvas is on the mirror only, so such a panel keeps to it.
    const canvasSource: ScreenCanvas | undefined =
      source.over || source.moving
        ? undefined
        : { canvas: source.canvas, area: source.area, paints: () => panel.paints, lit: () => source.lit?.() ?? null };
    const panel = { view, source, mirror, paints: 0, direct: false };
    panel.direct = canvasSource !== undefined;
    open.set(id, panel);
    deps.screens.add({ id, stream, track, canvasSource, width: mirror.width, height: mirror.height, label: source.title, stop, panel: true, ...(source.guest ? { usable: true } : {}) });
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
        if (!deps.screens.isHere(id)) continue;
        const changed = panel.source.render();
        if (changed) panel.paints++;
        // Nobody sees the video of a private direct panel or of one with no friend there; fallback panels still paint locally.
        const watch = deps.needsKeepalive?.(id) ?? true;
        if (!panel.direct || watch) panel.mirror.refresh(panel.source, changed, nowMs, watch);
      }
    },
    /** Repaints one open panel (or all of them) so a newly joined or toggled viewer gets a frame right away. */
    repaint(id?: string): void {
      for (const [other, { source, mirror }] of open) if (id === undefined || id === other) mirror.repaint(source);
    },
    /** The pointer is on the panel `id` at `u`,`v`, or on none of them. */
    point(id: string | null, u = 0, v = 0): void {
      for (const [other, panel] of open) panel.source.point(other === id ? { u, v } : null);
    },
    button(id: string, u: number, v: number, down: boolean): void {
      const source = of(id)?.source;
      if (!source) return;
      // Let go off the panel, `u`,`v` is where it was pressed: what was held stays where it was carried to.
      if (down) {
        source.point({ u, v });
        source.down();
      } else source.up();
    },
    scroll(id: string, dy: number): void {
      of(id)?.source.scroll?.(dy);
    },
    /** Whether the friend is shown the panel `id` now, and may use it. */
    usable: (id: string): boolean => of(id)?.source.guest !== undefined && deps.screens.prefs(id).shared,
    /** The friend uses the panel `id`; false when it is none they can use. */
    guest(id: string, input: GuestInput): boolean {
      const source = of(id)?.source;
      if (!source?.guest) return false;
      source.guest(deps.screens.prefs(id).shared ? input : { kind: 'cancel' });
      return true;
    },
    /** For a build that takes over: the next one draws them again. */
    dispose(): void {
      for (const [id, panel] of open) {
        panel.source.dispose();
        deps.screens.remove(id);
        panel.mirror.dispose();
      }
      open.clear();
    },
  };
}

export type PinnedPanels = ReturnType<typeof createPinnedPanels>;
