/** What this browser remembers of the offers between the two players, so that they outlast a reload and a friend who is away. */
import { isObject } from '../shared/json.ts';
import { defineKind, type Collection } from '../store/store.ts';
import type { SharedFile } from './messages.ts';

export interface Share {
  direction: 'out' | 'in';
  /** What the files are for: `file` for those a player just shares; others have a receiver of their own (host.ts). */
  kind: string;
  /** Of two offers of a kind with the same key, the later replaces the earlier. */
  key: string;
  name: string;
  about: string;
  files: SharedFile[];
  /** `offered`: not answered yet. `accepted`: on its way. */
  state: 'offered' | 'accepted' | 'declined' | 'done';
  /** Why an accepted one does not go on. */
  problem?: string;
  /** Taken off the list. Kept so that a page which has not heard the end of it does not offer it anew. */
  hidden?: true;
}

const STATES: readonly unknown[] = ['offered', 'accepted', 'declined', 'done'];
/** Those that are over are remembered up to this many. */
const MAX_SETTLED = 60;

export const shareKind = defineKind<Share>({
  name: 'file-share',
  read: (raw) => (isObject(raw) && Array.isArray(raw.files) && STATES.includes(raw.state) ? (raw as unknown as Share) : null),
});

export const isOpen = ({ state }: Share): boolean => state === 'offered' || state === 'accepted';
export const sizeOf = ({ files }: Pick<Share, 'files'>): number => files.reduce((sum, { size }) => sum + size, 0);

/** Forgets the oldest of those that are over and that nobody looks at any more. */
export function prune(kept: Collection<Share>): void {
  const over = kept.all().filter(([, share]) => !isOpen(share) && (share.hidden || share.direction === 'out' || share.kind !== 'file'));
  for (const [id] of over.slice(0, Math.max(0, over.length - MAX_SETTLED))) kept.remove(id);
}
