/** What plugins use of the sharing of files between the two players (fileShare/host.ts). */
import type { KeptFile } from './kept.ts';

/** The kind these offers are of. */
export const PLUGIN_OFFER = 'plugin';

export interface PluginOffer {
  kind: string;
  /** The plugin's id: a newer offer of it takes the place of the one before. */
  key: string;
  name: string;
  about: string;
  /** All of them are in the file store. */
  files: readonly KeptFile[];
}

/** What became of an offer. */
export interface OfferState {
  state: 'offered' | 'downloading' | 'declined' | 'done' | 'failed';
  problem: string;
  /** Bytes that are with the friend, of `total`. */
  received: number;
  total: number;
}

export interface PluginSharing {
  /** Kept until the friend has answered, also while they are away. Throws with words for the player. */
  offer(offer: PluginOffer): Promise<unknown>;
  withdraw(kind: string, key: string): void;
  stateOf(kind: string, key: string): OfferState | null;
  subscribe(fn: () => void): () => void;
  /** `received`: this player said yes, and every file is in the store, until this has resolved. */
  receiver(kind: string, receiver: { question(offer: PluginOffer): string; received(offer: PluginOffer): Promise<void> }): () => void;
}
