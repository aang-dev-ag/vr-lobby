/**
 * The question whether an agent may change a setting that opens up something of the player's
 * (settings/agentAccess.ts): a window which only the player's own press
 * answers. No window op of an agent reaches it.
 */
import * as THREE from 'three';
import type { Question } from '../settings/agentAccess.ts';
import { Button, Text, Title, Window, type UiContent } from '../ui/elements.ts';
import { UiWindows } from '../ui/windows.ts';

/** The buttons work only after this long, so that a press that was on its way does nothing. */
const ARM_MS = 1200;

/** Unanswered so long, it is a no. */
export const ANSWER_MS = 80_000;
const ID = 'setting';

export interface SettingQuestionOptions {
  scene: THREE.Scene;
  head: () => { pos: THREE.Vector3; forward: THREE.Vector3 };
  /** Words for this player: a caption, also in VR. */
  say: (text: string) => void;
  now?: () => number;
}

export function settingQuestionWindow(question: Question, answer?: (allow: boolean) => void): UiContent {
  const press = (allow: boolean): (() => void) | undefined => (answer ? () => answer(allow) : undefined);
  return Window('Your approval', [
    Title(`Let ${question.who} change a setting?`, 'warn'),
    Text(`Setting: ${question.label}`),
    Text(`New value: ${question.value}`),
    Text(question.why, 'warn'),
    Button('Do not change it', press(false), 'primary'),
    Button('Allow', press(true), 'danger'),
    Text('Only you can answer; closing this window is a no.', 'muted'),
  ]);
}

export function createSettingQuestion(opts: SettingQuestionOptions) {
  const now = opts.now ?? (() => performance.now());
  const windows = new UiWindows(undefined, undefined, { frame: 'approval' });
  opts.scene.add(windows.group);

  const queue: Array<{ question: Question; settle: (allow: boolean) => void; until: number }> = [];
  let armedAt = Infinity;
  let held = false;
  let up = false;

  const render = (fresh = false): void => {
    const first = queue[0];
    up = first !== undefined && !held;
    if (!first || held) return void windows.close(ID);
    const { pos, forward } = opts.head();
    const armed = armedAt === -Infinity;
    windows.show(ID, settingQuestionWindow(first.question, armed ? (allow) => answer(first, allow) : undefined), {
      head: pos,
      forward,
      ...(fresh ? { place: 'front' as const } : {}),
      onClose: () => answer(first, false),
    });
  };

  const raise = (): void => {
    armedAt = now() + ARM_MS;
    render(true);
  };

  const answer = (to: (typeof queue)[number], allow: boolean): void => {
    if (queue[0] !== to) return;
    queue.shift();
    windows.close(ID);
    to.settle(allow);
    if (queue.length) raise();
    else up = false;
  };

  return {
    question: windows,
    group: windows.group,
    ask(question: Question): Promise<boolean> {
      return new Promise((settle) => {
        queue.push({ question, settle, until: now() + ANSWER_MS });
        if (queue.length > 1) return;
        opts.say(`${question.who} asks to change a setting: it needs your OK.`);
        if (!held) raise();
      });
    },
    /** Another question of the player's own is up: one is asked at a time. */
    hold(on: boolean): void {
      if (held === on) return;
      held = on;
      if (queue.length && !held) raise();
      else render();
    },
    update(): void {
      const first = queue[0];
      if (!first) return;
      if (now() >= first.until) return answer(first, false);
      if (!up) return;
      if (armedAt !== -Infinity && now() >= armedAt) {
        armedAt = -Infinity;
        render();
      }
      windows.update(opts.head().pos);
    },
    dispose(): void {
      for (const { settle } of queue.splice(0)) settle(false);
      windows.dispose();
    },
  };
}
export type SettingQuestion = ReturnType<typeof createSettingQuestion>;
