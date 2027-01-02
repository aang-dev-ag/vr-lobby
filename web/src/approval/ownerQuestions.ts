/**
 * The questions only the player's own hand may answer: a persona's approval (docs/PERSONAS.md) and whether an
 * agent may change a setting of theirs. To the scene they are one panel, which the pointer asks before
 * anything else, and one question is up at a time: a setting's waits while a persona's is asked.
 */
import type { BridgeConfig } from '../agents/bridgeSettings.ts';
import type * as THREE from 'three';
import { createPersonaDoor, type PersonaPage } from '../persona/door.ts';
import { PanelStack } from '../scene/panelStack.ts';
import type { Question } from '../settings/agentAccess.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { TalkStream } from '../agents/talk/agentTalk.ts';
import type { PageMessage } from '../agents/linkFrames.ts';
import type { SettingQuestion } from './settingQuestion.ts';

export interface OwnerQuestionsPage extends Omit<PersonaPage, 'link' | 'onQuestion'> {
  /** The link to the own bridge, looked up each time: it is made anew. */
  link: () => { sendPersona(frame: PageMessage): boolean; listen(onText?: (text: string) => void, stt?: string): TalkStream | null; readonly bridgeConfig?: BridgeConfig | null };
}

/** The question about an agent's change of a setting, loaded when the first one is asked. */
function settingDoor(page: OwnerQuestionsPage) {
  let impl: Promise<SettingQuestion> | null = null;
  let loaded: SettingQuestion | null = null;
  let held = false;
  let disposed = false;

  const load = (): Promise<SettingQuestion> => {
    impl ??= import('./settingQuestion.ts').then(({ createSettingQuestion }) => {
      loaded = createSettingQuestion({ scene: page.stage.scene, head: () => page.stage.getListenerPose(), say: page.say });
      loaded.hold(held);
      return loaded;
    });
    return impl;
  };

  const of = (): ScenePanel | null => loaded?.question ?? null;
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
    /** False where it could not be shown. */
    ask: (question: Question): Promise<boolean> =>
      load().then(
        (q) => (disposed ? false : q.ask(question)),
        (err: unknown) => {
          console.warn('[vr-lobby] the question about a setting cannot be shown:', err);
          impl = null;
          return false;
        },
      ),
    hold(on: boolean): void {
      held = on;
      loaded?.hold(on);
    },
    groups: (): readonly THREE.Object3D[] => (loaded ? [loaded.group] : []),
    update: (): void => loaded?.update(),
    dispose(): void {
      disposed = true;
      loaded?.dispose();
    },
  };
}

export function createOwnerQuestions(page: OwnerQuestionsPage) {
  const settings = settingDoor(page);
  const personas = createPersonaDoor({
    ...page,
    onQuestion: (up) => settings.hold(up),
  });
  const question: ScenePanel = new PanelStack(() => [personas.question, settings.panel]);

  const questions = {
    /** Whether an agent may change a setting of the player's. */
    askSetting: settings.ask,
    /** What takes the pointer before everything else (scene/panelStack.ts). */
    question,
    /** What the page's link to its bridge is made with. */
    link: personas.link,
    /** What an agent's picture of the room leaves out. */
    groups: (): readonly THREE.Object3D[] => [...personas.groups(), ...settings.groups()],
    update(): void {
      personas.update();
      settings.update();
    },
    dispose(): void {
      personas.dispose();
      settings.dispose();
    },
  };
  return { personas, questions };
}
