/** The Plugins window: fetched when it is first opened, since the window library is too large for the page's start. */
import type * as THREE from 'three';
import { createFieldInput } from '../persona/field.ts';
import { UiWindows } from '../ui/windows.ts';
import type { PluginsHost } from './host.ts';
import { MAX_ADDRESS_CHARS } from './model.ts';
import { pluginsContent, type PluginsActions } from './view.ts';

const WINDOW = 'plugins';
/** What the two do elsewhere (who is in which room, what a frame takes) shows after at most this long. */
const LOOK_MS = 500;

export function createPluginsWindow(scene: THREE.Scene, head: () => { pos: THREE.Vector3; forward: THREE.Vector3 }, host: PluginsHost) {
  const field = createFieldInput();
  const windows = new UiWindows(undefined, undefined, {}, undefined, () => field.ownerBusy());
  scene.add(windows.group);
  let address = '';
  let typing = false;
  let selection: readonly [number, number] | null = null;
  let removing: string | null = null;
  let drawn = '';
  let lookedMs = 0;

  const leaveField = (): void => {
    typing = false;
    selection = null;
    field.close();
  };

  const actions: PluginsActions = {
    type(range) {
      if (typing) {
        if (range) {
          selection = range;
          field.setSelection(...range);
        }
        return render();
      }
      typing = true;
      selection = range ?? [address.length, address.length];
      field.open({
        value: address,
        max: MAX_ADDRESS_CHARS,
        label: 'Address of a plugin',
        selection,
        onChange(value, now) {
          address = value;
          selection = now;
          render();
        },
        onSelection(now) {
          selection = now;
          render();
        },
        onDone: actions.done,
      });
      render();
    },
    clear() {
      address = '';
      if (typing) selection = [0, 0];
      field.clear();
      render();
    },
    done() {
      leaveField();
      render();
    },
    add() {
      leaveField();
      const asked = address;
      void host.add(asked).then((added) => {
        // One that was refused stays, to be put right.
        if (added && address === asked) address = '';
        render();
      });
    },
    update: (url) => void host.update(url),
    setOn: (url, on) => host.setOn(url, on),
    askRemove(url) {
      removing = url;
      render();
    },
    remove(url) {
      removing = null;
      host.remove(url);
      render();
    },
    go: (room) => void host.go(room),
    portal: (room) => host.portal(room),
  };

  function render(fresh = false): void {
    if (!fresh && !windows.has(WINDOW)) return;
    const model = { ...host.view(), address, typing, selection, removing };
    const key = JSON.stringify(model);
    // Every drawing paints and uploads the window.
    if (!fresh && key === drawn) return;
    drawn = key;
    const { pos, forward } = head();
    windows.show(WINDOW, pluginsContent(model, actions), { head: pos, forward, ...(fresh ? { place: 'front' as const } : {}), onClose: leaveField });
  }
  const unsubscribe = host.subscribe(() => render());

  return {
    panel: windows,
    field,
    actions,
    get open(): boolean {
      return windows.has(WINDOW);
    },
    /** Opens it where the player looks, or draws it anew where it stands. */
    show: (): void => render(!windows.has(WINDOW)),
    toggle(): void {
      if (windows.has(WINDOW)) windows.close(WINDOW);
      else render(true);
    },
    typing: (): HTMLTextAreaElement | null => field.element(),
    blur(): void {
      if (typing) actions.done();
    },
    update(nowMs: number): void {
      if (!windows.has(WINDOW)) return;
      windows.update(head().pos);
      if (nowMs - lookedMs < LOOK_MS) return;
      lookedMs = nowMs;
      render();
    },
    dispose(): void {
      unsubscribe();
      leaveField();
      windows.dispose();
    },
  };
}

export type PluginsWindow = ReturnType<typeof createPluginsWindow>;
