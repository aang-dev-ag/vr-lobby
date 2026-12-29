/**
 * The board of changes, fetched once the room is up: nothing needs it in the first moment, and it keeps
 * the page's first download within its budget.
 */
import type * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import type { MarkdownBoard } from '../ui/markdownBoard.ts';
import type { ChangeBoard, BoardOptions } from './board.ts';

export class DeferredChangeBoard {
  /** Null until it has arrived. */
  board: ChangeBoard | null = null;
  /** Null until it has arrived. */
  summaryBoard: MarkdownBoard | null = null;
  private disposed = false;

  constructor(updated: boolean, scene: THREE.Scene, options: BoardOptions, arrived?: () => void) {
    void import('./board.ts')
      .then((mod) => {
        if (this.disposed) return;
        this.board = new mod.ChangeBoard(updated, options);
        scene.add(this.board.group);
        arrived?.();
      })
      .catch((err: unknown) => console.warn('[vr-lobby] Could not load the board of changes:', err));
    void import('./summaryBoard.ts')
      .then((mod) => {
        if (this.disposed) return;
        this.summaryBoard = mod.createSummaryBoard();
        scene.add(this.summaryBoard.group);
        arrived?.();
      })
      .catch((err: unknown) => console.warn('[vr-lobby] Could not load the summary board:', err));
  }

  panels(): ScenePanel[] {
    return [...(this.board ? [this.board] : []), ...(this.summaryBoard ? [this.summaryBoard] : [])];
  }

  dispose(): void {
    this.disposed = true;
    this.board?.dispose();
    this.summaryBoard?.dispose();
  }
}
