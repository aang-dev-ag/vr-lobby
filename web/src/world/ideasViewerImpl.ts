/**
 * The window of the players' private ideas repository (IDEA-23): its Markdown files, and one of them at a
 * time. It is the player's own until they share it in its menu; then the friend sees it and can turn its
 * pages too. Only "Update" is the owner's: it stands under the content, where the friend cannot press.
 */
import * as THREE from 'three';
import { Button, Item, Label, List, Markdown, Row, Status, Window, type UiElement } from '../ui/elements.ts';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Shareable } from '../ui/share.ts';
import { UiWindows } from '../ui/windows.ts';
import type { IdeasFile, IdeasSource } from './agentLink.ts';
import { splitPages } from './ideasPages.ts';

export interface IdeasViewerStage {
  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
}

export interface IdeasViewerImpl {
  readonly group: THREE.Group;
  readonly panel: ScenePanel;
  elements(): Iterable<Shareable>;
  movables(): readonly Movable[];
  open(): void;
  update(): void;
  dispose(): void;
}

const ID = 'ideas';
const TITLE = 'Ideas';
const MAX_LISTED = 100;

export function createIdeasViewerImpl(stage: IdeasViewerStage, source: () => IdeasSource | null): IdeasViewerImpl {
  const windows = new UiWindows();
  windows.group.name = 'ideas-windows';
  let files: readonly IdeasFile[] = [];
  /** The file that is open, by path; null for the list. */
  let reading: string | null = null;
  let page = 0;
  let busy = false;
  let problem = '';

  const turnTo = (path: string | null, to = 0): void => {
    reading = path;
    page = to;
    show();
    for (const window of windows.elements()) window.scrollTop = 0;
  };

  const list = (): UiElement[] => {
    if (files.length === 0) return busy || problem ? [] : [Label('No Markdown files.', 'muted')];
    return [
      List(
        files.slice(0, MAX_LISTED).map((file) => {
          const heading = /^#+\s+(.+)$/m.exec(file.text)?.[1] ?? '';
          return Item(file.path, heading.slice(0, 120), () => turnTo(file.path));
        }),
      ),
      ...(files.length > MAX_LISTED ? [Label(`${files.length - MAX_LISTED} more are not listed.`, 'muted')] : []),
    ];
  };

  const read = (file: IdeasFile): UiElement[] => {
    const pages = splitPages(file.text);
    page = Math.min(page, pages.length - 1);
    const nav = Row([
      Button('All files', () => turnTo(null)),
      ...(pages.length > 1
        ? [
            Button('Previous', page > 0 ? () => turnTo(file.path, page - 1) : undefined),
            Button('Next', page < pages.length - 1 ? () => turnTo(file.path, page + 1) : undefined),
          ]
        : []),
    ]);
    const where = pages.length > 1 ? `${file.path} · ${page + 1} / ${pages.length}` : file.path;
    return [Label(where, 'muted'), nav, Markdown(pages[page] ?? '', { allowLocalLinks: false }), nav];
  };

  /** `bring`: it comes in front of the player, as it was (also shared, if it was). */
  const show = (bring = false): void => {
    const file = files.find((f) => f.path === reading);
    const { pos, forward } = stage.getListenerPose();
    windows.show(
      ID,
      {
        ...Window(TITLE, [
          ...(busy ? [Status('fetching', 'Reading…')] : []),
          ...(problem ? [Status('problem', problem)] : []),
          ...(file ? read(file) : list()),
        ]),
        footer: [Row([Button('Update', busy ? undefined : () => void load(true), 'primary')])],
      },
      { head: pos, forward, ...(bring ? { place: 'front' as const } : {}) },
    );
  };

  const load = async (pull: boolean): Promise<void> => {
    if (busy) return;
    const repo = source();
    busy = !!repo;
    problem = repo ? '' : 'Connect a lobby bridge that has the ideas repository.';
    show();
    if (!repo) return;
    const result = await repo.load(pull);
    busy = false;
    if (result.ok) {
      files = result.files;
      problem = result.warning ?? '';
    } else problem = result.error;
    // Closed meanwhile: it does not come back by itself.
    if (windows.has(ID)) show();
  };

  return {
    group: windows.group,
    panel: windows,
    elements: () => windows.elements(),
    movables: () => windows.movables(),
    open() {
      show(true);
      void load(false);
    },
    update() {
      windows.update(stage.getListenerPose().pos);
    },
    dispose() {
      windows.dispose();
    },
  };
}
