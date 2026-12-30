/**
 * The page's Storage drawer: whether the browser keeps what the lobby keeps, and export and import. Also asks
 * the browser to keep it, and tells the player when it will not.
 */
import { keptProblem, keptStore } from './kept.ts';
import { REFUSED_NOTICE, requestPersistence, storageStatus } from './persist.ts';
import { setShares, SHARED_KINDS, shares } from './sharing.ts';

const size = (bytes: number): string => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`);

/** `say` is for answering the player's own press: a timed notice by itself would redraw the page later, in VR. */
export function wireStorageControls(say: (text: string) => void): void {
  const el = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;
  const button = el<HTMLButtonElement>('btn-storage');
  const drawer = el('storage-drawer');
  const status = el('storage-status');
  const ask = el<HTMLButtonElement>('btn-storage-keep');
  const file = el<HTMLInputElement>('storage-file');
  if (!button || !drawer || !status || !ask || !file) return;
  for (const kind of SHARED_KINDS) {
    const box = el<HTMLInputElement>(`share-${kind}`);
    if (!box) continue;
    box.checked = shares(kind);
    box.onchange = () => setShares(kind, box.checked);
  }

  const show = async (): Promise<void> => {
    const problem = keptProblem();
    const { persistence, usage } = await storageStatus();
    const kept = persistence === 'granted' ? 'The browser keeps this.' : persistence === 'refused' ? REFUSED_NOTICE : 'This browser cannot promise to keep it.';
    status.textContent = problem ? `The database cannot be used (${problem}). Settings are kept as before.` : `${kept}${usage ? ` ${size(usage)} used.` : ''}`;
    ask.classList.toggle('hidden', persistence !== 'refused');
    // Told on the button, once and for as long as it is so.
    button.textContent = persistence === 'refused' ? 'Storage (not protected)' : 'Storage';
  };

  button.onclick = () => {
    drawer.classList.toggle('hidden');
    void show();
  };
  ask.onclick = () =>
    void requestPersistence().then((result) => {
      if (result === 'refused') say(REFUSED_NOTICE);
      return show();
    });
  if (keptStore()?.persistent) void requestPersistence().then(show);

  const download = async (): Promise<void> => {
    const store = keptStore();
    if (!store) return;
    await store.stored();
    const { exportBackup } = await import('./backup.ts');
    const backup = await exportBackup(store.backend);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: 'application/json' }));
    link.download = `vr-lobby-${backup.exported.slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  };

  let mode: 'merge' | 'replace' = 'merge';
  const upload = async (chosen: File): Promise<void> => {
    const store = keptStore();
    if (!store) return;
    const { importBackup, readBackup } = await import('./backup.ts');
    const backup = readBackup(await chosen.text());
    const question =
      mode === 'replace'
        ? 'Replace what this browser keeps with the file? What is here now and not in the file is deleted. The page reloads.'
        : 'Add what is in the file and not here? What is here stays. The page reloads.';
    if (!window.confirm(question)) return;
    await importBackup(store.backend, backup, mode);
    window.location.reload();
  };

  const run = (work: Promise<void>): void => {
    work.catch((err: unknown) => {
      status.textContent = err instanceof Error ? err.message : String(err);
    });
  };
  for (const [id, pick] of [
    ['btn-storage-merge', 'merge'],
    ['btn-storage-replace', 'replace'],
  ] as const) {
    const choose = el<HTMLButtonElement>(id);
    if (choose) {
      choose.onclick = () => {
        mode = pick;
        file.click();
      };
    }
  }
  const save = el<HTMLButtonElement>('btn-storage-export');
  if (save) save.onclick = () => run(download());
  file.onchange = () => {
    const chosen = file.files?.[0];
    file.value = '';
    if (chosen) run(upload(chosen));
  };
}
