/**
 * Composes the Voices picker and the Voice recorder behind one small handle so `main.ts` stays
 * concise and within its line budget.
 */
import type * as THREE from 'three';
import { PanelStack } from '../../scene/panelStack.ts';
import type { FieldInput } from '../../persona/field.ts';
import type { Movable } from '../../ui/movable.ts';
import { createVoicePicker, type VoicePickerPage } from './voicePicker.ts';
import { createVoiceRecorder } from './voiceRecorder.ts';
import type { VoiceTemplateAccess } from './templateLink.ts';

export interface VoiceToolsPage extends VoicePickerPage {
  templates: () => VoiceTemplateAccess | undefined;
  ensureMic: () => Promise<void>;
  micTrack: () => MediaStreamTrack | null;
  ensureAudioContext: () => Promise<AudioContext>;
}

export function createVoiceTools(page: VoiceToolsPage) {
  const picker = createVoicePicker(page);
  const recorder = createVoiceRecorder({
    stage: page.stage,
    templates: page.templates,
    ensureMic: page.ensureMic,
    micTrack: page.micTrack,
    ensureAudioContext: page.ensureAudioContext,
  });
  const panel = new PanelStack(() => [picker.panel, recorder.panel]);

  return {
    picker,
    recorder,
    panel,
    get field(): FieldInput | null {
      return recorder.field;
    },
    typing: (): HTMLTextAreaElement | null => recorder.typing(),
    blur: (): void => recorder.blur(),
    movables: (): Movable[] => [...picker.movables(), ...recorder.movables()],
    groups: (): readonly THREE.Object3D[] => [...picker.groups(), ...recorder.groups()],
    toggle: (): void => picker.toggle(),
    openRecorder: (): void => recorder.openWindow(),
    toggleRecorder: (): void => recorder.toggle(),
    update(): void {
      picker.update();
      recorder.update();
    },
    dispose(): void {
      picker.dispose();
      recorder.dispose();
    },
  };
}
