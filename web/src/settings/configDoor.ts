/**
 * The config menu: the big window with every setting, opened from the wrist menu or the page. This is the
 * door, small enough to be in the page from the start; the window and its content are fetched when first opened.
 */
import type * as THREE from 'three';
import { createFieldInput, type FieldInput } from '../persona/field.ts';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { ServicesModel } from '../services/view.ts';
import type { ConfigActions, ConfigModel, Editing } from './configContent.ts';
import type { ConfigWindow } from './configWindow.ts';
import type { Registry, SectionId, Setting } from './registry.ts';

/** How often an open menu is looked over for what changed elsewhere. */
const LOOK_MS = 250;

export interface ConfigDoorPage {
  stage: { scene: THREE.Scene; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  registry: Registry;
  /** That section is on show: told whenever the open menu is looked over. */
  shown?: (section: SectionId) => void;
  /** Why a setting of the bridge's was not made or kept, and what is being done or waited for so that one holds. */
  notes?: () => { problem: string; note: string };
  /** What the Services tab lists. */
  services: () => Omit<ServicesModel, 'open'>;
}

export function createConfigDoor(page: ConfigDoorPage) {
  const field: FieldInput = createFieldInput();
  let window: ConfigWindow | null = null;
  let content: typeof import('./configContent.ts') | null = null;
  let loading = false;
  let disposed = false;
  let section: SectionId = 'together';
  let editing: Editing | null = null;
  let problem = '';
  let service: string | null = null;
  let drawn = '';
  let looked = -Infinity;

  const model = (): ConfigModel => {
    const notes = page.notes?.();
    return { services: { ...page.services(), open: service }, section, settings: page.registry.list(), editing, problem: problem || notes?.problem || '', note: notes?.note ?? '' };
  };

  const render = (fresh = false): void => {
    if (!window || !content || (!fresh && !window.open)) return;
    page.shown?.(section);
    const next = model();
    const key = content.configKey(next);
    if (!fresh && key === drawn) return;
    drawn = key;
    window.show(content.configContent(next, actions), page.stage.getListenerPose(), fresh);
  };

  const write = (key: string, value: string): void => {
    const why = page.registry.write(key, value);
    problem = why === null ? '' : `Not changed: ${why}`;
    render();
  };

  /** Keeps what was typed and leaves the field. A secret left empty stays as it was. */
  const finish = (): void => {
    const done = editing;
    if (!done) return;
    editing = null;
    field.close();
    const setting = page.registry.find(done.key);
    if (setting && !(setting.kind === 'text' && setting.secret && done.value === '')) write(done.key, done.value);
    render();
  };

  const actions: ConfigActions = {
    service(ref) {
      finish();
      service = ref;
      problem = '';
      render();
    },
    section(id) {
      finish();
      service = null;
      section = id;
      problem = '';
      render();
    },
    write(key, value) {
      finish();
      write(key, value);
    },
    edit(setting: Setting) {
      if (editing?.key === setting.key || setting.kind !== 'text') return;
      finish();
      const value = setting.secret ? '' : setting.get();
      editing = { key: setting.key, value, selection: [value.length, value.length] };
      field.open({
        value,
        max: setting.max,
        label: setting.label,
        onChange: (next, selection) => {
          if (!editing) return;
          editing = { key: editing.key, value: next, selection };
          render();
        },
        onSelection: (selection) => {
          if (!editing) return;
          editing = { ...editing, selection };
          render();
        },
        onDone: finish,
      });
      render();
    },
    select(start, end) {
      field.setSelection(start, end);
      if (editing) editing = { ...editing, selection: [start, end] };
      render();
    },
    clear() {
      field.clear();
      render();
    },
    done: finish,
  };

  const closed = (): void => {
    editing = null;
    field.close();
  };

  const open = (): void => {
    if (window && content) return render(true);
    if (loading) return;
    loading = true;
    void Promise.all([import('./configWindow.ts'), import('./configContent.ts')]).then(
      ([windows, contents]) => {
        if (disposed) return;
        content = contents;
        window = windows.createConfigWindow(page.stage.scene, closed);
        render(true);
      },
      (err: unknown) => {
        console.warn('[vr-lobby] the settings menu is not available:', err);
        loading = false;
      },
    );
  };

  const of = (): ScenePanel | null => window?.panel ?? null;
  const panel: ScenePanel = {
    intersect: (origin, direction, holding) => of()?.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => of()?.aim(origin, direction) ?? null,
    clearAim: () => of()?.clearAim(),
    press: () => of()?.press() ?? false,
    release: () => of()?.release(),
    scroll: (dy) => of()?.scroll(dy),
  };

  return {
    panel,
    /** The field being typed into, for dictation; null when there is none. */
    get field(): FieldInput | null {
      return editing ? field : null;
    },
    get isOpen(): boolean {
      return window?.open ?? false;
    },
    /** Opens it in front of the player, or closes it. */
    toggle(): void {
      if (window?.open) {
        finish();
        window.close();
        return;
      }
      open();
    },
    movables: (): Movable[] => window?.panel.movables() ?? [],
    /** What an agent's picture of the room leaves out. */
    groups: (): THREE.Object3D[] => (window ? [window.panel.group] : []),
    update(head: THREE.Vector3, nowMs: number): void {
      if (!window?.open) return;
      if (nowMs - looked >= LOOK_MS) {
        looked = nowMs;
        render();
      }
      window.panel.update(head);
    },
    dispose(): void {
      disposed = true;
      field.close();
      window?.panel.dispose();
    },
  };
}
export type ConfigDoor = ReturnType<typeof createConfigDoor>;
