/** Sharing files as `main.ts` uses it once it is here (door.ts): the offers, their window, and how files come and go. */
import type * as THREE from 'three';
import type { Session } from '../app/feature.ts';
import { fileStore } from '../files/store.ts';
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import { memoryBackend } from '../store/db.ts';
import { diskStore } from '../store/records.ts';
import { createStore } from '../store/store.ts';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import { createAgentFileOps } from './agentOps.ts';
import { createFileShare, type Offer, type ShareView } from './host.ts';
import { shareKind } from './kept.ts';
import { MAX_FILES, MAX_FILE_BYTES } from './messages.ts';
import { browserParts } from './parts.ts';
import { sizeText, type FileShareModel } from './view.ts';
import type { FileShareWindow } from './window.ts';

/** How often it is looked whether the connection is another one. Not in the frame loop, which rests in a hidden tab. */
const LOOK_MS = 500;
/** The browser asks the player about a page that saves many files by itself. */
const SAVE_ALONE = 10;

export interface FileShareDoorPage {
  session: Session;
  stage: { scene: THREE.Scene; readonly inVR: boolean; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  peer: () => WebRTCPeer | null;
  /** A line for the player, wherever they are. */
  say: (text: string) => void;
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function createFileSharePart(page: FileShareDoorPage) {
  const store = await fileStore();
  const kept = await (diskStore() ?? createStore(memoryBackend())).collection(shareKind);
  const friend = (): string => page.session.friendName;
  let window_: FileShareWindow | null = null;
  let disposed = false;
  let note = '';

  const files = createFileShare({
    friendName: friend,
    channel: () => page.peer()?.filesDc ?? null,
    say: page.say,
    asks() {
      page.say(`${friend()} wants to share something with you`);
      void open((shown) => shown.show());
    },
    store,
    parts: browserParts(),
    kept,
  });

  const model = (): FileShareModel => ({
    note,
    friend: friend(),
    reachable: files.reachable,
    connected: page.session.connected,
    inVR: page.stage.inVR,
    shares: files
      .list()
      .reverse()
      .map((share) => ({ ...share, question: share.state === 'offered' && share.direction === 'in' ? files.question(share) : '' })),
  });
  const noted = (text: string): void => {
    note = text;
    window_?.render();
  };

  /** Hands the files of an offer to the browser's downloads. */
  async function save(share: ShareView): Promise<void> {
    for (const { path, hash } of share.files) {
      const blob = await store.get(hash);
      if (!blob) throw new Error(`${path} is not in this browser any more`);
      const address = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = address;
      link.download = path.slice(path.lastIndexOf('/') + 1);
      link.click();
      // The download reads it after this has returned.
      setTimeout(() => URL.revokeObjectURL(address), 60_000);
    }
  }

  /** Offers them as one; gives the offer's id. Throws with words for the player. */
  async function offer(chosen: readonly File[], about = ''): Promise<string> {
    const large = chosen.find(({ size }) => size > MAX_FILE_BYTES);
    if (large) throw new Error(`${large.name} is too large: up to ${MAX_FILE_BYTES / 1024 / 1024} MB can be shared.`);
    if (chosen.length > MAX_FILES) throw new Error(`Those are ${chosen.length} files; ${MAX_FILES} can go at once.`);
    const offered: Array<Offer['files'][number]> = [];
    for (const file of chosen) {
      noted(`Reading ${file.name}…`);
      offered.push({ path: file.name, hash: await store.put(file), size: file.size });
    }
    const id = await files.offer({ kind: 'file', key: crypto.randomUUID(), name: chosen.length === 1 ? chosen[0]!.name : `${chosen[0]!.name} and ${chosen.length - 1} more`, about, files: offered });
    noted('');
    return id;
  }

  /** Offers what the player chose or dropped. */
  async function share(chosen: readonly File[]): Promise<void> {
    if (chosen.length === 0) return;
    try {
      await offer(chosen);
    } catch (err) {
      noted(`Not shared: ${words(err)}`);
    }
  }

  const chooser = document.createElement('input');
  chooser.type = 'file';
  chooser.multiple = true;
  chooser.onchange = () => {
    const chosen = [...(chooser.files ?? [])];
    // So that the same file can be chosen again.
    chooser.value = '';
    void share(chosen);
  };

  /** The window is made when it is first shown. */
  async function open(then: (shown: FileShareWindow) => void): Promise<void> {
    try {
      const { createFileShareWindow } = await import('./window.ts');
      if (disposed) return;
      window_ ??= createFileShareWindow(page.stage.scene, () => page.stage.getListenerPose(), model, {
        choose: () => chooser.click(),
        accept: (id) => void files.accept(id),
        decline: (id) => files.decline(id),
        takeBack: files.takeBack,
        forget: (id) => files.forget(id),
        save(id) {
          const share = files.list().find((one) => one.id === id);
          if (share) save(share).catch((err: unknown) => noted(`Not saved: ${words(err)}`));
        },
      });
      then(window_);
    } catch (err) {
      page.say(`The shared files cannot be shown: ${words(err)}`);
    }
  }

  const leaving = new AbortController();
  const hasFiles = (ev: DragEvent): boolean => ev.dataTransfer?.types.includes('Files') === true;
  window.addEventListener('dragover', (ev) => hasFiles(ev) && ev.preventDefault(), { signal: leaving.signal });
  window.addEventListener(
    'drop',
    (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      // A folder comes as a file that cannot be read.
      const dropped = [...(ev.dataTransfer?.items ?? [])].filter((item) => item.kind === 'file' && !item.webkitGetAsEntry?.()?.isDirectory).flatMap((item) => item.getAsFile() ?? []);
      void open((shown) => shown.show());
      if (dropped.length === 0) return noted('A folder cannot be shared: choose the files in it.');
      void share(dropped);
    },
    { signal: leaving.signal },
  );

  files.receiver('file', {
    question: ({ name, files: { length }, total }) => `${friend() || 'Your friend'} wants to send you ${length === 1 ? name : `${length} files`} (${sizeText(total)}). Download ${length === 1 ? 'it' : 'them'}?`,
    async received(share) {
      page.say(`${share.name} is here`);
      if (share.files.length <= SAVE_ALONE) await save(share);
    },
  });
  files.subscribe(() => window_?.render());
  files.look();
  const looking = setInterval(() => {
    files.look();
    window_?.render();
  }, LOOK_MS);

  return {
    /** For other features that share files of a kind of their own. */
    files,
    agentOps: createAgentFileOps({ files, offer, friendName: friend, say: page.say }),
    share,
    toggle: (): void => void open((shown) => shown.toggle()),
    show: (): void => void open((shown) => shown.show()),
    panels: (): readonly ScenePanel[] => (window_ ? [window_.panel] : []),
    movables: (): readonly Movable[] => window_?.panel.movables() ?? [],
    update: (): void => window_?.update(),
    dispose(): void {
      disposed = true;
      clearInterval(looking);
      leaving.abort();
      files.dispose();
      window_?.dispose();
    },
  };
}

export type FileSharePart = Awaited<ReturnType<typeof createFileSharePart>>;
