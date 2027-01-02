/**
 * Which plugins the two players have: one record for each address, compared with the friend's copy like the rest of
 * what is kept (sync/sources.ts), so that one that either removes is gone for both. With an address goes the hash of
 * the file as it was when it was added or last updated: both pages run that very file.
 */
import { isObject } from '../shared/json.ts';
import { defineKind } from '../store/store.ts';
import { isLocalAddress, readAddress } from './model.ts';

export interface KeptPlugin {
  /** Of this adding of it: one that is added again after it was removed is another. */
  born: string;
  /** SHA-256 of the file, in hex. Empty for a file on this computer, which is read anew each time. */
  hash: string;
  /** Removed. Kept so that the friend's copy of it goes too. */
  gone?: true;
}

const HASH = /^[0-9a-f]{64}$/;

const isAddress = (url: string): boolean => {
  try {
    return readAddress(url) === url;
  } catch {
    return false;
  }
};

/** By its address. */
export const pluginKind = defineKind<KeptPlugin>({
  name: 'plugin',
  read: (raw) => {
    if (!isObject(raw) || typeof raw.born !== 'string' || typeof raw.hash !== 'string') return null;
    return { born: raw.born, hash: raw.hash, ...(raw.gone === true ? { gone: true as const } : {}) };
  },
});

/** Whether a page may take this from the friend: an address that works there too, and a file that is known. */
export const canShare = (url: string, hash: unknown): hash is string => isAddress(url) && !isLocalAddress(url) && typeof hash === 'string' && HASH.test(hash);
