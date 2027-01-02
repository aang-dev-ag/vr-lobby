/** What plugins use of the sharing of files between the two players (fileShare/): they say what is offered, and what becomes of it. */
import type { KeptFile } from './kept.ts';

/** The kind these offers are of. */
export const PLUGIN_OFFER = 'plugin';

export interface PluginOffer {
  kind: typeof PLUGIN_OFFER;
  /** The plugin's id: a newer offer of it takes the place of the one before. */
  key: string;
  name: string;
  about: string;
  /** All of them are in the file store. */
  files: KeptFile[];
}

/** What the friend did with an offer. */
export type OfferState =
  | { state: 'offered' | 'declined' | 'done' | 'failed' }
  | { state: 'downloading'; received: number; total: number };

export interface PluginSharing {
  offer(offer: PluginOffer): void;
  withdraw(kind: typeof PLUGIN_OFFER, key: string): void;
  stateOf(kind: typeof PLUGIN_OFFER, key: string): OfferState | null;
  subscribe(fn: () => void): () => void;
  /** `received`: this player said yes, and every file is in the store. */
  receiver(kind: typeof PLUGIN_OFFER, receiver: { question(offer: PluginOffer): string; received(offer: PluginOffer): Promise<void> }): void;
}
