/**
 * The avatar renderer the page uses: the simple bust, and in its place the realistic head while the
 * player has chosen that (avatarSettings.ts) and it has loaded. The name over the head and the hands
 * are the bust's in both. The realistic head and the glTF loader are downloaded only when chosen;
 * until they are there, and if they cannot be had, the simple bust is shown.
 */
import * as THREE from 'three';
import { avatarSettings, onAvatarSettings, reportRealisticHead } from './avatarSettings.ts';
import { MinimalVoxelBustRenderer, type MinimalBustOptions } from './minimalBustRenderer.ts';
import type { RealisticHead } from './realisticHead.ts';
import type { AvatarRenderer, AvatarRendererState } from './types.ts';

export class SwitchingAvatarRenderer implements AvatarRenderer {
  readonly id = 'switching-v2';
  readonly object: THREE.Object3D;
  private readonly bust: MinimalVoxelBustRenderer;
  private head: RealisticHead | null = null;
  private wanted = false;
  /** Counts the changes of mind, so that the answer to an old one is dropped. */
  private asked = 0;
  private readonly headQuaternion = new THREE.Quaternion();
  private readonly stop: () => void;

  constructor(
    opts: MinimalBustOptions,
    private readonly load: () => Promise<{ RealisticHead: new () => RealisticHead }> = () => import('./realisticHead.ts'),
  ) {
    this.bust = new MinimalVoxelBustRenderer(opts);
    this.object = this.bust.object;
    this.stop = onAvatarSettings((settings) => this.want(settings.head === 'realistic'));
    this.want(avatarSettings().head === 'realistic');
  }

  /** Which of the two is drawn now. */
  get showing(): 'bust' | 'realistic' {
    return this.head?.loaded ? 'realistic' : 'bust';
  }

  private want(on: boolean): void {
    if (on === this.wanted) return;
    this.wanted = on;
    const ask = ++this.asked;
    if (!on) {
      this.drop();
      reportRealisticHead('');
      return;
    }
    reportRealisticHead('Loading…');
    this.load()
      .then(async ({ RealisticHead }) => {
        if (ask !== this.asked) return;
        const head = new RealisticHead();
        this.head = head;
        await head.ready;
        if (ask !== this.asked) return;
        this.object.add(head.object);
        this.bust.setBustVisible(false);
        reportRealisticHead('Shown');
      })
      .catch((err: unknown) => {
        if (ask !== this.asked) return;
        this.drop();
        reportRealisticHead(`Not shown: ${err instanceof Error ? err.message : String(err)}`);
        console.warn('[vr-lobby] The realistic head is not available; the simple one is shown:', err);
      });
  }

  private drop(): void {
    if (this.head) {
      this.object.remove(this.head.object);
      this.head.dispose();
      this.head = null;
    }
    this.bust.setBustVisible(true);
  }

  getMouthWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return this.head?.loaded ? this.head.getMouthWorldPosition(out) : this.bust.getMouthWorldPosition(out);
  }

  getHandModes(): ReturnType<MinimalVoxelBustRenderer['getHandModes']> {
    return this.bust.getHandModes();
  }

  update(state: AvatarRendererState, dtSec: number): void {
    this.bust.update(state, dtSec);
    const { head } = this;
    if (head?.loaded) {
      const q = state.pose.quaternion;
      head.update(state.face, this.headQuaternion.set(q[0], q[1], q[2], q[3]), this.bust.shoulderYaw, dtSec);
    }
  }

  dispose(): void {
    this.stop();
    this.asked++;
    this.drop();
    this.bust.dispose();
  }
}
