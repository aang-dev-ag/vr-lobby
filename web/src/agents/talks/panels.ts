/**
 * The panels of conversations between personas: each a window with all of its lines, which both players see. It hangs in
 * the middle over those who talk and turns to each player, until it is put elsewhere by its gizmo. Here is which
 * conversations there are, and which of them the player hid or moved.
 */
import * as THREE from 'three';
import { Transcript, Window, type UiContent } from '../../ui/elements.ts';
import { TRANSCRIPT_ROW_PX } from '../../ui/transcript.ts';
import type { Anchor, UiWindow } from '../../ui/window.ts';
import { UiWindows } from '../../ui/windows.ts';
import type { TalkChoice, TalkStage, TalkView } from './types.ts';

/** Rows that show at once; the rest is scrolled to. */
const ROWS = 12;
/** So many are in an agent's menu. */
const MAX_CHOICES = 5;

/** Of who came first, second and so on. */
const TONES = ['agent', 'user', 'friend', 'good'] as const;
const titleOf = ({ between }: TalkView): string => (between.length < 3 ? between.join(' and ') : `${between.slice(0, -1).join(', ')} and ${between.at(-1)}`);

export function talkContent(talk: TalkView): UiContent {
  const lines = talk.lines.flatMap(({ from, text }, id) => [
    { kind: 'who' as const, text: from, tone: TONES[Math.max(0, talk.between.indexOf(from)) % TONES.length]!, id },
    { kind: 'text' as const, text, id },
  ]);
  return { ...Window(titleOf(talk), [Transcript(lines, 'Nothing said yet.')]), subtitle: talk.turn === null ? 'The conversation is over' : `${talk.turn} speaks next` };
}

/** How fast a panel goes to where it belongs as somebody joins, leaves or walks: most of the way in this. */
const SETTLE_MS = 250;
/** Between a panel and one under it. */
const APART_M = 0.05;

export function createPanels(stage: TalkStage) {
  const talks = new Map<string, TalkView>();
  /** Those the player put elsewhere. */
  const moved = new Set<string>();
  const windows = new UiWindows(
    undefined,
    undefined,
    { stickToEnd: true, fixedHeight: true, viewPx: ROWS * TRANSCRIPT_ROW_PX, resizable: 'reflow', forBoth: true, home: { label: 'Back between them', away: (id) => moved.has(id) && middle(id, spot.clone()), back: (id) => show(talks.get(id)!, true) } },
    undefined,
    undefined,
    (id) => void moved.add(id),
  );
  stage.scene.add(windows.group);
  const spot = new THREE.Vector3();

  /** In the middle between those who talk, over their heads; false where none of them has a body in this room. */
  const middle = (id: string, out: THREE.Vector3): boolean => {
    const { here = [], ended } = talks.get(id) ?? {};
    // Once it is over they go their ways, and it stays.
    if (ended) return false;
    let found = 0;
    let top = -Infinity;
    out.set(0, 0, 0);
    for (const who of here) {
      if (!stage.over(who, spot)) continue;
      found++;
      out.add(spot);
      top = Math.max(top, spot.y);
    }
    if (found === 0) return false;
    out.multiplyScalar(1 / found).setY(top);
    return true;
  };

  /** Lifts `out` over what hangs there already: the panels of the agents, and those of talks that began before. */
  const clear = (id: string, out: THREE.Vector3): void => {
    const { widthM = 0, heightM = 0 } = windows.get(id) ?? {};
    const near: UiWindow[] = [...stage.hanging()];
    for (const other of talks.keys()) {
      if (other === id) break;
      const window = windows.has(other) && windows.follows(other) ? windows.get(other) : undefined;
      if (window) near.push(window);
    }
    const inTheWay = near
      .filter(({ group: { position: p }, widthM: w }) => Math.hypot(p.x - out.x, p.z - out.z) < (w + widthM) / 2)
      .sort((a, b) => a.group.position.y - b.group.position.y);
    for (const { group, heightM: h } of inTheWay) {
      const { y } = group.position;
      if (out.y < y + h / 2 + APART_M && out.y + heightM > y - h / 2) out.y = y + h / 2 + APART_M;
    }
  };

  const between = (id: string): Anchor => {
    let at: THREE.Vector3 | null = null;
    let lastMs = 0;
    return (out) => {
      if (!middle(id, out)) return false;
      clear(id, out);
      const now = performance.now();
      if (at) out.copy(at.lerp(out, 1 - Math.exp(-(now - lastMs) / SETTLE_MS)));
      else at = out.clone();
      lastMs = now;
      return true;
    };
  };

  /** `afresh`: it opens, or goes back to where it belongs; else it stays where it is. */
  const show = (talk: TalkView, afresh: boolean): void => {
    const { pos, forward } = stage.getListenerPose();
    const hangs = afresh && middle(talk.id, spot.clone());
    if (afresh) moved.delete(talk.id);
    windows.show(talk.id, talkContent(talk), { head: pos, forward, shared: true, ...(hangs ? { anchor: between(talk.id), billboard: 'tilt' } : {}) });
  };

  return {
    panel: windows,

    /**
     * A conversation began, went on or ended. `past`: it does not come up by itself, as it is from before the page was
     * loaded or stands in the friend's panel already.
     */
    told(args: Record<string, unknown>): void {
      const { past, ...talk } = args as unknown as TalkView & { past?: true };
      // Where the friend's panel of it hangs between them already, one opened here is to be read elsewhere.
      if (past) delete talk.here;
      const fresh = !talks.has(talk.id);
      talks.set(talk.id, talk);
      if (fresh && !past) {
        // The next conversation of a persona takes the place of its last one.
        for (const last of talks.values()) if (last.ended && last.convos.some((c) => talk.convos.includes(c))) windows.close(last.id);
      }
      // One that the player hid stays hidden, until they show it from the menu of either persona.
      if (windows.holds(talk.id) || (fresh && !past)) show(talk, !windows.holds(talk.id));
    },

    of: (convo: string): TalkChoice[] =>
      [...talks.values()]
        .filter((t) => t.convos.includes(convo) && t.lines.length > 0)
        .sort((a, b) => b.started_ms - a.started_ms)
        .slice(0, MAX_CHOICES)
        .map((t) => ({
          id: t.id,
          label: `${titleOf(t)}, ${new Date(t.started_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          open: windows.has(t.id),
          toggle: () => {
            const here = windows.has(t.id);
            // One that stands in another room is opened anew in this one.
            windows.close(t.id);
            if (!here) show(t, true);
          },
        })),

    update(): void {
      windows.update(stage.getListenerPose().pos);
    },
    dispose: (): void => windows.dispose(),
  };
}
export type TalkPanels = ReturnType<typeof createPanels>;
