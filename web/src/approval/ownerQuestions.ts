/**
 * The questions only the player's own hand may answer: a persona's approval (docs/PERSONAS.md) and whether a
 * script that is not sandboxed may run (docs/BRIDGE-EXTENSIONS.md). To the scene they are one panel, which
 * the pointer asks before anything else, and one question is up at a time: a script's waits while a
 * persona's is asked.
 */
import type * as THREE from 'three';
import { createPersonaDoor, type PersonaPage } from '../persona/door.ts';
import { PanelStack } from '../scene/panelStack.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { TalkStream } from '../world/agentTalk.ts';
import type { PageMessage, ScriptAnswer } from '../world/bridgeV2.ts';
import type { ScriptQuestion } from './scriptQuestion.ts';

export interface OwnerQuestionsPage extends Omit<PersonaPage, 'link' | 'onQuestion'> {
  /** The link to the own bridge, looked up each time: it is made anew. */
  link: () => { sendPersona(frame: PageMessage): boolean; answerScript(answer: ScriptAnswer): boolean; listen(): TalkStream | null };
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

export function createOwnerQuestions(page: OwnerQuestionsPage) {
  const scripts = scriptDoor(page);
  const personas = createPersonaDoor({ ...page, onQuestion: (up) => scripts.hold(up) });
  const question: ScenePanel = new PanelStack(() => [personas.question, scripts.panel]);

  const questions = {
    /** What takes the pointer before everything else (scene/panelStack.ts). */
    question,
    /** What the page's link to its bridge is made with. */
    link: { ...personas.link, onScriptPrompt: (prompt: unknown): void => scripts.prompt(prompt) },
    /** What an agent's picture of the room leaves out. */
    groups: (): readonly THREE.Object3D[] => [...personas.groups(), ...scripts.groups()],
    update(): void {
      personas.update();
      scripts.update();
    },
    dispose(): void {
      personas.dispose();
      scripts.dispose();
    },
  };
  return { personas, questions };
}
