/**
 * What the agent's turns did to the panel, for the player's Keep and Undo.
 *
 * Before a turn the panel's documents are copied; after it the copy is compared with what is there.
 * Undo puts the copy back. The host stores the copy with the panel, so that a pending change outlives
 * the page.
 */
import type { PanelState } from '../panelSchema.ts';
import { MAX_CHANGES, type Change } from '../types.ts';
import type { Files } from './composer.ts';
import { isId } from './validator.ts';
import { isObject } from '../../shared/json.ts';

const LABEL_CHARS = 80;

type Entry = Change['changes'][number];
type Kind = Entry['kind'];
const KINDS: readonly Kind[] = ['added', 'updated', 'removed'];

/** Equality of JSON values, whatever the order of the properties. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && same(a[k], b[k]));
}

function differences(before: Files, after: Files): Array<[string, Kind]> {
  const paths: Array<[string, Kind]> = [];
  for (const [path, old] of before) {
    if (!after.has(path)) paths.push([path, 'removed']);
    else if (!same(old, after.get(path))) paths.push([path, 'updated']);
  }
  for (const path of after.keys()) if (!before.has(path)) paths.push([path, 'added']);
  return paths.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The entries and the label of what differs; null when nothing does. */
export function describeChange(before: Files, after: Files): Change | null {
  const paths = differences(before, after);
  if (paths.length === 0) return null;
  const widgets: Array<[string, Kind]> = [];
  let layout: Kind | undefined;
  for (const [path, kind] of paths) {
    const id = /^widgets\/(.*)\.json$/.exec(path)?.[1];
    if (id !== undefined && isId(id)) widgets.push([id, kind]);
    else layout = kind;
  }

  const changes: Entry[] = [];
  const parts: string[] = [];
  for (const kind of KINDS) {
    const ids = widgets.filter(([, k]) => k === kind).map(([id]) => id);
    changes.push(...ids.map((id): Entry => ({ kind, what: 'widget', id })));
    if (ids.length === 1) parts.push(`${kind} the ${ids[0]} widget`);
    else if (ids.length > 1) parts.push(`${kind} ${ids.length} widgets`);
  }
  if (layout) {
    changes.push({ kind: layout, what: 'layout' });
    parts.push(`${layout} the layout`);
  }

  let label = parts.join(', ');
  if (label.length > LABEL_CHARS) {
    const short: string[] = [];
    if (widgets.length > 0) short.push(widgets.length === 1 ? '1 widget' : `${widgets.length} widgets`);
    if (layout) short.push('the layout');
    label = `changed ${short.join(' and ')}`;
  }
  return { label: label.charAt(0).toUpperCase() + label.slice(1), changes: changes.slice(0, MAX_CHANGES) };
}

/** The panel as it was before the change that waits. */
export interface Before {
  files: Files;
  state: PanelState;
}

/** The copy from before the pending change, and what the change is. */
export class Changes {
  private copy: Before | null = null;
  private change: Change | null = null;
  /** Between [`beginTurn`] and [`endTurn`]. */
  private inTurn = false;

  /**
   * What [`before`] gave on an earlier load, against the panel as it is now. A copy left by a turn
   * that never ended counts like a pending one: both are what the player can still undo.
   */
  static load(before: Before | null, now: Files): Changes {
    const changes = new Changes();
    if (before) {
      changes.copy = before;
      changes.inTurn = true;
      changes.endTurn(now);
    }
    return changes;
  }

  /** What has to survive a reload; null when nothing does. */
  get before(): Before | null {
    return this.copy;
  }

  get pending(): Change | null {
    return this.change;
  }

  private forget(): void {
    this.copy = null;
    this.change = null;
    this.inTurn = false;
  }

  /** Before a turn. Keeps a change that was pending. */
  beginTurn(now: Before): void {
    this.copy = { files: new Map(now.files), state: now.state };
    this.change = null;
    this.inTurn = true;
  }

  /** After the turn, however it ended: what it changed, which is then pending. */
  endTurn(now: Files): Change | null {
    if (!this.inTurn) return this.change;
    this.inTurn = false;
    this.change = this.copy ? describeChange(this.copy.files, now) : null;
    if (!this.change) this.forget();
    return this.change;
  }

  /** False when nothing was pending. */
  keep(): boolean {
    if (!this.change) return false;
    this.forget();
    return true;
  }

  /** The documents to put back, or null when nothing was pending. */
  undo(): Files | null {
    if (!this.change || !this.copy) return null;
    const { files } = this.copy;
    this.forget();
    return files;
  }
}
