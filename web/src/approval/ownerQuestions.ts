/**
 * The questions only the player's own hand may answer: a persona's approval (docs/PERSONAS.md) and whether a
 * script that is not sandboxed may run (docs/BRIDGE-EXTENSIONS.md). To the scene they are one panel, which
 * the pointer asks before anything else, and one question is up at a time: a script's waits while a
 * persona's is asked.
 */
import type { BridgeConfig } from '../world/bridgeSettings.ts';
import type * as THREE from 'three';
import { createPersonaDoor, type PersonaPage } from '../persona/door.ts';
import { PanelStack } from '../scene/panelStack.ts';
import type { Question } from '../settings/agentAccess.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { TalkStream } from '../world/agentTalk.ts';
import type { PageMessage, ScriptAnswer } from '../world/bridgeV2.ts';
import type { ScriptQuestion } from './scriptQuestion.ts';
import type { SettingQuestion } from './settingQuestion.ts';

export interface OwnerQuestionsPage extends Omit<PersonaPage, 'link' | 'onQuestion'> {
  /** The link to the own bridge, looked up each time: it is made anew. */
  link: () => { sendPersona(frame: PageMessage): boolean; answerScript(answer: ScriptAnswer): boolean; listen(onText?: (text: string) => void, stt?: string): TalkStream | null; readonly bridgeConfig?: BridgeConfig | null };
}

/**
 * The question about a script, whose window and code load when a bridge first asks one: until then the
 * page holds only what the bridge last said and whether a persona's question is up.
 */
function scriptDoor(page: OwnerQuestionsPage) {
  let impl: ScriptQuestion | null = null;
  let loading = false;
  let disposed = false;
  let asked: unknown = null;
  let held = false;

  const load = (): void => {
    if (loading) return;
    loading = true;
    void import('./scriptQuestion.ts').then(
      ({ createScriptQuestion }) => {
        if (disposed) return;
        impl = createScriptQuestion({
          scene: page.stage.scene,
          head: () => page.stage.getListenerPose(),
          send: (answer) => page.link().answerScript(answer),
          say: page.say,
        });
        impl.hold(held);
        if (asked !== null) impl.prompt(asked);
      },
      (err: unknown) => {
        // The script stays blocked; the bridge asks again on the next connection.
        console.warn('[vr-lobby] the question about a script cannot be shown:', err);
        loading = false;
      },
    );
  };

  const of = (): ScenePanel | null => impl?.question ?? null;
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
    /** `script.prompt` of the bridge: a question, or `null` for none, also when the bridge is gone. */
    prompt(value: unknown): void {
      asked = value;
      if (impl) return value === null ? impl.gone() : impl.prompt(value);
      if (value !== null) load();
    },
    hold(on: boolean): void {
      held = on;
      impl?.hold(on);
    },
    groups: (): readonly THREE.Object3D[] => (impl ? [impl.group] : []),
    update: (): void => impl?.update(),
    dispose(): void {
      disposed = true;
      impl?.dispose();
    },
  };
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
  const scripts = scriptDoor(page);
  const personas = createPersonaDoor({
    ...page,
    onQuestion: (up) => {
      scripts.hold(up);
      settings.hold(up);
    },
  });
  const question: ScenePanel = new PanelStack(() => [personas.question, scripts.panel, settings.panel]);

  const questions = {
    /** Whether an agent may change a setting of the player's. */
    askSetting: settings.ask,
    /** What takes the pointer before everything else (scene/panelStack.ts). */
    question,
    /** What the page's link to its bridge is made with. */
    link: { ...personas.link, onScriptPrompt: (prompt: unknown): void => scripts.prompt(prompt) },
    /** What an agent's picture of the room leaves out. */
    groups: (): readonly THREE.Object3D[] => [...personas.groups(), ...scripts.groups(), ...settings.groups()],
    update(): void {
      personas.update();
      scripts.update();
      settings.update();
    },
    dispose(): void {
      personas.dispose();
      scripts.dispose();
      settings.dispose();
    },
  };
  return { personas, questions };
}
