/** Asking the browser not to delete what the lobby keeps when the disk runs short (docs/STORAGE.md §7). */

export type Persistence = 'granted' | 'refused' | 'unsupported';

export interface StorageStatus {
  persistence: Persistence;
  /** Bytes, where the browser says. */
  usage?: number;
  quota?: number;
}

export const REFUSED_NOTICE =
  'This browser may delete what the lobby keeps when space runs short. Bookmark or install the page, then ask again under Storage.';

type Manager = Partial<Pick<StorageManager, 'persist' | 'persisted' | 'estimate'>> | undefined;
const manager = (): Manager => (typeof navigator === 'undefined' ? undefined : navigator.storage);

/** Asks, unless it has been granted before. Some browsers put the question to the player. */
export async function requestPersistence(storage: Manager = manager()): Promise<Persistence> {
  if (!storage?.persist || !storage.persisted) return 'unsupported';
  try {
    return (await storage.persisted()) || (await storage.persist()) ? 'granted' : 'refused';
  } catch {
    return 'refused';
  }
}

export async function storageStatus(storage: Manager = manager()): Promise<StorageStatus> {
  if (!storage?.persisted) return { persistence: 'unsupported' };
  const persistence: Persistence = (await storage.persisted().catch(() => false)) ? 'granted' : 'refused';
  const estimate = await storage.estimate?.().catch(() => undefined);
  return {
    persistence,
    ...(estimate?.usage === undefined ? {} : { usage: estimate.usage }),
    ...(estimate?.quota === undefined ? {} : { quota: estimate.quota }),
  };
}
