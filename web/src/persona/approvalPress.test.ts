/**
 * The approval question pressed as the player presses it: real windows and a ray, the trigger held over
 * several frames. (controller.test.ts stands in for the windows, so it cannot see a press get lost.)
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { PageMessage, Prompt } from '../agents/linkFrames.ts';
import type { UiWindow } from '../ui/window.ts';
import type { UiWindows } from '../ui/windows.ts';
import { createPersonas } from './controller.ts';
import { ARM_MS } from './prompt.ts';

const PROMPT: Prompt = { id: 7, kind: 'persona', title: 'Allow Riddler?', lines: ['For: you.'], detail: 'Be brief.', warnings: ['It approves by itself.'] };
const head = new THREE.Vector3(0, 1.6, 0);

async function page() {
  const sent: PageMessage[] = [];
  const questions: boolean[] = [];
  let time = 0;
  const personas = createPersonas({
    scene: new THREE.Scene(),
    head: () => ({ pos: head.clone(), forward: new THREE.Vector3(0, 0, -1) }),
    key: Promise.resolve({ publicKey: 'k', id: 'me', sign: async () => '' }),
    storage: null,
    field: { open: () => {}, setSelection: () => {}, clear: () => {}, close: () => {}, element: () => null, guestLabel: () => null, ownerBusy: () => false, guestIdle: () => false, edit: () => {} },
    sendPeer: () => {},
    fingerprints: () => [],
    friendName: () => 'Ann',
    sendBridge: (frame) => sent.push(frame) > 0,
    say: () => {},
    friendAgentSays: () => {},
    onQuestion: (up) => questions.push(up),
    now: () => time,
  });
  await personas.ready;
  const frames = (ms: number): void => {
    time += ms;
    for (let i = 0; i < 3; i++) personas.update();
  };
  const answers = (): PageMessage[] => sent.filter((f) => f.type === 'persona.answer');
  return { personas, frames, answers, questions };
}

/** A ray from the head at the `index`th button of the question. */
function rayAt(prompts: UiWindows, index: number): [THREE.Vector3, THREE.Vector3] {
  const [window] = [...prompts.elements()] as [UiWindow];
  const rect = window.rectOf(index)!;
  const mesh = window.mesh;
  const local = new THREE.Vector3(
    ((rect.x + rect.w / 2) / window.size.widthPx - 0.5) * mesh.scale.x,
    (0.5 - (rect.y + rect.h / 2) / window.heightPx) * mesh.scale.y,
    0,
  );
  window.group.updateMatrixWorld(true);
  return [head.clone(), window.group.localToWorld(local).sub(head).normalize()];
}

const BUTTONS = [
  { name: 'Allow until I revoke it', allow: true, session: false },
  { name: 'Allow for this session', allow: true, session: true },
  { name: 'No', allow: false, session: false },
];

describe('pressing the approval question', () => {
  it.each(BUTTONS.map((b, index) => ({ ...b, index })))('$name answers when the trigger is held over several frames', async ({ index, allow, session }) => {
    const t = await page();
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    t.frames(ARM_MS);
    const ray = rayAt(t.personas.question, index);
    t.personas.question.aim(...ray);
    expect(t.personas.question.press()).toBe(true);
    t.frames(100);
    // The bridge tells of the same question again while the trigger is down.
    t.personas.frame({ type: 'persona.prompt', prompt: { ...PROMPT } });
    t.personas.question.aim(...ray);
    t.personas.question.release();
    expect(t.answers()).toEqual([{ type: 'persona.answer', id: 7, allow, session }]);
  });

  it('tells the page when its question comes up and goes, so that another question waits its turn', async () => {
    const t = await page();
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    expect(t.questions.at(-1)).toBe(true);
    t.frames(ARM_MS);
    const ray = rayAt(t.personas.question, 2);
    t.personas.question.aim(...ray);
    t.personas.question.press();
    t.personas.question.release();
    expect(t.questions.at(-1)).toBe(false);
    t.personas.frame({ type: 'persona.prompt', prompt: { ...PROMPT, id: 8 } });
    expect(t.questions.at(-1)).toBe(true);
    t.personas.bridge(false);
    expect(t.questions.at(-1)).toBe(false);
  });

  it('ignores a press that began before the buttons armed', async () => {
    // Where the button will be: an unarmed button is not there to be found, so another page shows it.
    const armed = await page();
    armed.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    armed.frames(ARM_MS);
    const ray = rayAt(armed.personas.question, 0);
    const t = await page();
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    t.personas.question.aim(...ray);
    t.personas.question.press();
    t.frames(ARM_MS);
    t.personas.question.release();
    expect(t.answers()).toEqual([]);
  });
});
