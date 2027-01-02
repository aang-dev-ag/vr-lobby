/** Sharing files (protocol/files.md), as the page holds it: all of it is fetched as the page starts, since the first download is full. */
import type { AgentFile } from './agentOps.ts';
import type { FileShareDoorPage, FileSharePart } from './page.ts';

export function createFileShareDoor(page: FileShareDoorPage) {
  let disposed = false;
  const ready = import('./page.ts').then(async ({ createFileSharePart }) => {
    const part = await createFileSharePart(page);
    if (disposed) part.dispose();
    else door.part = part;
    return part;
  });
  ready.catch((err: unknown) => console.warn('[files] cannot be shared:', err));
  const door = {
    /** Null until it was fetched. */
    part: null as FileSharePart | null,
    /** For features that share files of their own. */
    ready,
    /** The page's ops for `file_share` and `file_list`. */
    ops: {
      file_offer: async (args: Record<string, unknown>) => (await ready).agentOps.file_offer(args as unknown as AgentFile),
      file_offers: async (args: Record<string, unknown>) => (await ready).agentOps.file_offers(args),
    },
    toggle: (): void => void ready.then((part) => part.toggle()),
    dispose(): void {
      disposed = true;
      door.part?.dispose();
    },
  };
  return door;
}

export type FileShareDoor = ReturnType<typeof createFileShareDoor>;
