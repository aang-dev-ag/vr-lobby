/**
 * The window in which a player picks which copy stands where both changed the same thing. A window of the
 * lobby's own, of the reusable parts, fetched when there is first a conflict.
 */
import type * as THREE from 'three';
import { Button, Item, Row, Text, Window, type UiContent, type UiElement } from '../ui/elements.ts';
import type { Movable } from '../ui/movable.ts';
import { UiWindows } from '../ui/windows.ts';
import type { Conflict } from './session.ts';

const WINDOW = 'two-copies';
const SHOWN = 12;
const VALUE_CHARS = 90;

export interface ConflictActions {
  pick(conflicts: Conflict[], side: 'mine' | 'theirs'): void;
  /** Later: they stay as they are, each their own, until the next time. */
  close(): void;
}

/** Read by a player, so without the marks of JSON: `color #00ff00`, `1, 0, 0.5`. */
function words(value: unknown): string {
  if (value === undefined || value === null) return 'none';
  if (typeof value === 'number') return String(Math.round(value * 100) / 100);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(words).join(', ');
  if (typeof value !== 'object') return JSON.stringify(value);
  return Object.entries(value)
    .map(([k, v]) => `${k} ${words(v)}`)
    .join('; ');
}

export function describeValue(value: unknown): string {
  const text = words(value);
  const line = text.replace(/\s+/g, ' ');
  return line.length > VALUE_CHARS ? `${line.slice(0, VALUE_CHARS - 1)}…` : line || 'empty';
}

export function conflictContent(conflicts: Conflict[], actions: ConflictActions): UiContent {
  const rows: UiElement[] = conflicts.slice(0, SHOWN).flatMap((c) => [
    Item(`${c.label}: ${c.field}`, `Yours: ${describeValue(c.mine)}`),
    Text(`Your friend’s: ${describeValue(c.theirs)}`, 'muted'),
    Row([Button('Keep mine', () => actions.pick([c], 'mine')), Button('Take theirs', () => actions.pick([c], 'theirs'))]),
  ]);
  return {
    ...Window('Two copies differ', [
      Text('You both changed these while apart. Until one of you picks, each keeps their own. A pick counts for both.'),
      ...rows,
      ...(conflicts.length > SHOWN ? [Text(`And ${conflicts.length - SHOWN} more.`, 'muted')] : []),
    ]),
    footer: [Row([Button('All mine', () => actions.pick(conflicts, 'mine')), Button('All theirs', () => actions.pick(conflicts, 'theirs'))])],
  };
}

export function createConflictWindow(scene: THREE.Scene, head: () => { pos: THREE.Vector3; forward: THREE.Vector3 }, actions: ConflictActions) {
  // A set of its own, the player's alone: no agent's window op reaches it.
  const windows = new UiWindows(undefined, undefined, {});
  scene.add(windows.group);
  return {
    panel: windows,
    group: windows.group,
    movables: (): Movable[] => windows.movables(),
    show(conflicts: Conflict[]): void {
      if (conflicts.length === 0) return void windows.close(WINDOW);
      const { pos, forward } = head();
      windows.show(WINDOW, conflictContent(conflicts, actions), { head: pos, forward, ...(windows.holds(WINDOW) ? {} : { place: 'front' as const }), onClose: () => actions.close() });
    },
    update: (at: THREE.Vector3) => windows.update(at),
    dispose: () => windows.dispose(),
  };
}
