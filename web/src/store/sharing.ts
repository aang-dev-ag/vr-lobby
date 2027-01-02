/**
 * What this player shares with the friend, per kind (docs/STORAGE.md §4). All are on until
 * switched off. Nothing else can be shared.
 */
import { browserKeys } from './kept.ts';

export const SHARED_KINDS = ['room', 'placement', 'persona', 'plugin'] as const;
export type SharedKind = (typeof SHARED_KINDS)[number];

const key = (kind: SharedKind): string => `vr-lobby.share.${kind}`;

export function shares(kind: SharedKind): boolean {
  try {
    return browserKeys.getItem(key(kind)) !== 'off';
  } catch {
    return true;
  }
}

export function setShares(kind: SharedKind, on: boolean): void {
  browserKeys.setItem(key(kind), on ? 'on' : 'off');
}
