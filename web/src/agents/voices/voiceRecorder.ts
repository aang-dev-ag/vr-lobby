/**
 * Lazy door for the Voice recorder window: imports only types at startup so the window library
 * stays out of `index-*.js`.
 */
import type * as THREE from 'three';
import type { FieldInput } from '../../persona/field.ts';
import type { Movable } from '../../ui/movable.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import type { RecorderWindow, RecorderWindowDeps } from './recorderWindow.ts';

export interface VoiceRecorderPage {
  stage: { scene: THREE.Scene; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  templates: RecorderWindowDeps['templates'];
  ensureMic: RecorderWindowDeps['ensureMic'];
  micTrack: RecorderWindowDeps['micTrack'];
  ensureAudioContext: RecorderWindowDeps['ensureAudioContext'];
  load?: () => Promise<typeof import('./recorderWindow.ts')>;
}

export function createVoiceRecorder(page: VoiceRecorderPage) {
  let win: RecorderWindow | null = null;
  let loading: Promise<RecorderWindow | null> | null = null;
  let disposed = false;

  const load = (): Promise<RecorderWindow | null> => {
    loading ??= (page.load ?? (() => import('./recorderWindow.ts')))().then(
      ({ createRecorderWindow }) => {
        if (disposed) return null;
        win = createRecorderWindow({
          scene: page.stage.scene,
          head: () => page.stage.getListenerPose(),
          templates: page.templates,
          ensureMic: page.ensureMic,
          micTrack: page.micTrack,
          ensureAudioContext: page.ensureAudioContext,
          onClose: () => {},
        });
        return win;
      },
      (err: unknown) => {
        console.warn('[vr-lobby] the Voice recorder is not available:', err);
        loading = null;
        return null;
      },
    );
    return loading;
  };

  const panel: ScenePanel = {
    intersect: (origin, direction, holding) => win?.panel.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => win?.panel.aim(origin, direction) ?? null,
    clearAim: () => win?.panel.clearAim(),
    press: () => win?.panel.press() ?? false,
    release: () => win?.panel.release(),
    scroll: (dy) => win?.panel.scroll(dy),
  };

  return {
    panel,
    get field(): FieldInput | null {
      return win?.field ?? null;
    },
    typing: (): HTMLTextAreaElement | null => win?.typing() ?? null,
    blur: (): void => win?.blur(),
    movables: (): Movable[] => win?.movables() ?? [],
    groups: (): readonly THREE.Object3D[] => (win ? [win.group] : []),
    get open(): boolean {
      return win?.open ?? false;
    },
    openWindow(): void {
      void load().then((w) => {
        if (w && !disposed) w.show(!w.open);
      });
    },
    toggle(): void {
      if (win?.open) return win.close();
      void load().then((w) => {
        if (w && !disposed && !w.open) w.show(true);
      });
    },
    update(): void {
      if (win?.open) win.update(page.stage.getListenerPose().pos);
    },
    dispose(): void {
      disposed = true;
      win?.dispose();
    },
  };
}

export type VoiceRecorder = ReturnType<typeof createVoiceRecorder>;
