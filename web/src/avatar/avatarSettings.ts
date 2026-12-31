/**
 * This player's choices for the avatars: how the friend's head is drawn here, and whether this
 * player's own face is moved by the neural model. Both are off until chosen (docs/CONFIG.md, Room).
 *
 * Kept in memory here; settings/sections/avatar.ts reads them from the browser at the start and
 * writes them back, since avatar/ stays behind its contract and knows no storage.
 */
export type HeadChoice = 'bust' | 'realistic';

export interface AvatarSettings {
  /** How the friend's head is drawn for this player. */
  head: HeadChoice;
  /** This player's face is moved by the neural model, which is downloaded for it (404 MB, once). */
  neuralFace: boolean;
}

export const DEFAULT_AVATAR_SETTINGS: Readonly<AvatarSettings> = { head: 'bust', neuralFace: false };

let current: AvatarSettings = { ...DEFAULT_AVATAR_SETTINGS };
const listeners = new Set<(settings: Readonly<AvatarSettings>) => void>();

export function avatarSettings(): Readonly<AvatarSettings> {
  return current;
}

/** What was kept, as far as it is valid; the rest as it is by default. */
export function parseAvatarSettings(stored: string): AvatarSettings {
  const out = { ...DEFAULT_AVATAR_SETTINGS };
  try {
    const raw: unknown = JSON.parse(stored);
    if (raw && typeof raw === 'object') {
      const { head, neuralFace } = raw as Record<string, unknown>;
      if (head === 'bust' || head === 'realistic') out.head = head;
      if (typeof neuralFace === 'boolean') out.neuralFace = neuralFace;
    }
  } catch {
    // Nothing kept yet, or not JSON.
  }
  return out;
}

export function setAvatarSettings(change: Partial<AvatarSettings>): void {
  const next = { ...current, ...change };
  if (next.head === current.head && next.neuralFace === current.neuralFace) return;
  current = next;
  for (const listener of [...listeners]) listener(current);
}

/** Calls `listener` on every change; returns how to stop. */
export function onAvatarSettings(listener: (settings: Readonly<AvatarSettings>) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** What the neural face is doing, in words for the player; empty while it is off. */
let neuralStatus = '';

export function neuralFaceStatus(): string {
  return neuralStatus;
}

export function reportNeuralFace(status: string): void {
  neuralStatus = status;
}

/** What the realistic head is doing, in words for the player; empty while it is not chosen. */
let headStatus = '';

export function realisticHeadStatus(): string {
  return headStatus;
}

export function reportRealisticHead(status: string): void {
  headStatus = status;
}
