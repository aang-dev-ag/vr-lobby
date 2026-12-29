/**
 * The board of changes, fetched once the room is up: nothing needs it in the first moment, and it keeps
 * the page's first download within its budget.
 */
import type * as THREE from 'three';
import type { ChangeBoard, BoardOptions } from './board.ts';

export class DeferredChangeBoard {
  /** Null until it has arrived. */
  board: ChangeBoard | null = null;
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
  }

  dispose(): void {
    this.disposed = true;
    this.board?.dispose();
  }
}
