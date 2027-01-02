/** The browser's own window for picking files, which opens on the computer's screen and not in the headset. */
import type { PickedFile } from './bundle.ts';

/** Nothing happens when the player picks none. `folder`: all that is in one. */
export function pickFiles(folder: boolean, picked: (files: PickedFile[]) => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  if (folder) input.webkitdirectory = true;
  else {
    input.accept = '.zip,.js,.mjs';
  }
  input.onchange = () => {
    const files = [...(input.files ?? [])].map((file) => ({ path: file.webkitRelativePath || file.name, blob: file }));
    if (files.length > 0) picked(files);
  };
  input.click();
}
