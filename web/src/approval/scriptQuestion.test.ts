/**
 * The question about a script, pressed as the player presses it: real windows and a ray. And what cannot
 * make, cover or answer it: an agent's windows, and everything that is not this module.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PanelStack } from '../scene/panelStack.ts';
import { Button, Text, Title, Window, type UiContent, type UiElement } from '../ui/elements.ts';
import { LAYERS } from '../ui/layers.ts';
import type { UiWindow } from '../ui/window.ts';
import { UiWindows } from '../ui/windows.ts';
import type { ScriptAnswer, ScriptPrompt } from '../world/bridgeV2.ts';
import { ARM_MS, createScriptQuestion, fingerprint, readScriptPrompt, scriptQuestionWindow } from './scriptQuestion.ts';

const HASH = 'ab12cd34'.padEnd(64, '0');
const PROMPT: ScriptPrompt = { id: '0123456789abcdef0123456789abcdef', name: 'extensions/shared/tidy.lua', extension: 'shared', origin: 'elsewhere (a shared pack)', runtime: 'lua', hash: HASH, waiting: 0 };
const OTHER: ScriptPrompt = { ...PROMPT, id: 'f'.repeat(32), name: 'extensions/shared/more.lua', hash: 'ee'.repeat(32) };
const head = new THREE.Vector3(0, 1.6, 0);
const forward = new THREE.Vector3(0, 0, -1);

function page() {
  const sent: ScriptAnswer[] = [];
  const said: string[] = [];
  let time = 0;
  const scene = new THREE.Scene();
  const question = createScriptQuestion({
    scene,
    head: () => ({ pos: head.clone(), forward: forward.clone() }),
    send: (answer) => sent.push(answer) > 0,
    say: (text) => said.push(text),
    now: () => time,
  });
  const frames = (ms: number): void => {
    time += ms;
    for (let i = 0; i < 3; i++) question.update();
  };
  return { question, frames, sent, said, scene };
}

const windowOf = (windows: UiWindows): UiWindow => [...windows.elements()][0]!;
/** What the window was given to draw. */
const contentOf = (window: UiWindow): UiContent => (window as unknown as { content: UiContent }).content;
const depthTested = (window: UiWindow): boolean => (window.mesh.material as THREE.Material).depthTest;

/** Every text the window shows, in order. */
function texts(windows: UiWindows): string[] {
  const out: string[] = [];
  const walk = (elements: readonly UiElement[]): void => {
    for (const element of elements) {
      const e = element as { text?: string; label?: string; children?: readonly UiElement[] };
      if (e.text !== undefined) out.push(e.text);
      if (e.label !== undefined) out.push(e.label);
      if (e.children) walk(e.children);
    }
  };
  walk(contentOf(windowOf(windows)).children);
  return out;
}

/** A ray from the head at the button with this label. */
function rayAt(windows: UiWindows, label: string): [THREE.Vector3, THREE.Vector3] {
  const window = windowOf(windows);
  const index = contentOf(window).children.filter((e) => e.type === 'Button').findIndex((b) => (b as { label: string }).label === label);
  const rect = window.rectOf(index)!;
  const local = new THREE.Vector3(((rect.x + rect.w / 2) / window.size.widthPx - 0.5) * window.mesh.scale.x, (0.5 - (rect.y + rect.h / 2) / window.heightPx) * window.mesh.scale.y, 0);
  window.group.updateMatrixWorld(true);
  return [head.clone(), window.group.localToWorld(local).sub(head).normalize()];
}

/** Where the button with this label is once the question is armed: an unarmed button is not there to be found. */
function armedRay(prompt: ScriptPrompt, label: string): [THREE.Vector3, THREE.Vector3] {
  const twin = page();
  twin.question.prompt(prompt);
  twin.frames(ARM_MS);
  return rayAt(twin.question.question, label);
}

/** The player points at a button and pulls the trigger over several frames. */
function press(t: ReturnType<typeof page>, label: string, panel: { aim: UiWindows['aim']; press: UiWindows['press']; release: UiWindows['release'] } = t.question.question, prompt = PROMPT): void {
  const ray = armedRay(prompt, label);
  panel.aim(...ray);
  panel.press();
  t.frames(100);
  panel.aim(...ray);
  panel.release();
}

describe('the question about a script', () => {
  it('says what asks to run, where it is from, that it is not sandboxed, and its fingerprint', () => {
    const t = page();
    t.question.prompt({ ...PROMPT, waiting: 2 });
    expect(t.question.asking()).toBe(true);
    const shown = texts(t.question.question).join('\n');
    for (const part of ['extensions/shared/tidy.lua', 'Extension: shared', 'It came from: elsewhere (a shared pack)', 'NOT sandboxed', 'whatever your lobby bridge can do', 'Fingerprint: ab12 cd34 (lua)', '2 more scripts wait', 'Run it', 'Do not run it']) {
      expect(shown).toContain(part);
    }
    expect(fingerprint(HASH)).toBe('ab12 cd34');
    expect(t.said).toEqual(['Your approval is asked: a script that is not sandboxed wants to run.']);
    // Its frame and layer are those of a question only the player answers: drawn over everything.
    const mesh = windowOf(t.question.question).mesh;
    expect(mesh.renderOrder).toBe(LAYERS.approval);
    expect(depthTested(windowOf(t.question.question))).toBe(false);
  });

  it.each([
    { label: 'Run it', run: true },
    { label: 'Do not run it', run: false },
  ])('$label answers for exactly the question that was shown, once', ({ label, run }) => {
    const t = page();
    t.question.prompt(PROMPT);
    t.frames(ARM_MS);
    // The bridge tells of the same question again while the trigger is down.
    const ray = rayAt(t.question.question, label);
    t.question.question.aim(...ray);
    expect(t.question.question.press()).toBe(true);
    t.frames(100);
    t.question.prompt({ ...PROMPT });
    t.question.question.aim(...ray);
    t.question.question.release();
    expect(t.sent).toEqual([{ id: PROMPT.id, hash: HASH, runtime: 'lua', run }]);
    // It is gone, and there is nothing left to press.
    expect(t.question.asking()).toBe(false);
    expect(t.question.question.has('script')).toBe(false);
  });

  it('has no buttons that work before it has been up a moment, and ignores a press that began before', () => {
    const armed = page();
    armed.question.prompt(PROMPT);
    armed.frames(ARM_MS);
    for (const label of ['Run it', 'Do not run it']) {
      const ray = rayAt(armed.question.question, label);
      const t = page();
      t.question.prompt(PROMPT);
      t.question.question.aim(...ray);
      t.question.question.press();
      t.frames(ARM_MS);
      t.question.question.release();
      expect(t.sent).toEqual([]);
    }
    // No element of the unarmed window carries anything to call.
    const unarmed = scriptQuestionWindow(PROMPT).children.filter((e) => e.type === 'Button') as Array<{ press?: () => void }>;
    expect(unarmed.map((b) => b.press)).toEqual([undefined, undefined]);
  });

  it('has no default: nothing answers by itself, however long it is up, and closing it decides nothing', () => {
    const t = page();
    t.question.prompt(PROMPT);
    t.frames(10 * 60 * 1000);
    expect(t.sent).toEqual([]);
    expect(t.question.asking()).toBe(true);
    // Closed to decide later: no answer, and the same question does not come back on this connection.
    t.question.question.close('script', true);
    t.question.prompt({ ...PROMPT, waiting: 1 });
    t.frames(ARM_MS);
    expect(t.sent).toEqual([]);
    expect(t.question.asking()).toBe(false);
    // The bridge asks under a new id when the page connects again: then it is shown.
    t.question.gone();
    t.question.prompt({ ...PROMPT, id: '1'.repeat(32) });
    expect(t.question.asking()).toBe(true);
  });

  it('shows one question at a time, the next when the bridge sends it', () => {
    const t = page();
    t.question.prompt({ ...PROMPT, waiting: 1 });
    t.frames(ARM_MS);
    press(t, 'Run it');
    expect([...t.question.question.elements()]).toHaveLength(0);
    t.question.prompt(OTHER);
    expect([...t.question.question.elements()]).toHaveLength(1);
    expect(texts(t.question.question).join('\n')).toContain('more.lua');
    // The buttons of the new question arm anew: the press that answered the first cannot answer it.
    press(t, 'Run it', undefined, OTHER);
    expect(t.sent).toHaveLength(1);
    t.frames(ARM_MS);
    press(t, 'Do not run it', undefined, OTHER);
    expect(t.sent).toEqual([expect.objectContaining({ id: PROMPT.id, run: true }), { id: OTHER.id, hash: OTHER.hash, runtime: 'lua', run: false }]);
    // The bridge takes it away: nothing is shown.
    t.question.prompt(OTHER);
    t.question.prompt(null);
    expect(t.question.asking()).toBe(false);
  });

  it('waits while a persona question is up, and arms anew when it comes back', () => {
    const t = page();
    t.question.prompt(PROMPT);
    t.frames(ARM_MS);
    t.question.hold(true);
    expect(t.question.question.has('script')).toBe(false);
    t.question.hold(false);
    expect(t.question.question.has('script')).toBe(true);
    press(t, 'Run it');
    expect(t.sent).toEqual([]);
    t.frames(ARM_MS);
    press(t, 'Run it');
    expect(t.sent).toHaveLength(1);
  });

  it('does not show a question that is not whole, and draws what the bridge says as plain text', () => {
    for (const broken of [null, 'x', {}, { ...PROMPT, id: 'short' }, { ...PROMPT, hash: 'zz' }, { ...PROMPT, name: '' }, { ...PROMPT, origin: 7 }, { ...PROMPT, runtime: 'l\nua' }]) {
      expect(readScriptPrompt(broken)).toBeNull();
    }
    const read = readScriptPrompt({ ...PROMPT, name: 'a\u202eb\nc', waiting: 1e9, extra: 'ignored' })!;
    expect(read.name).toBe('a b c');
    expect(read.waiting).toBe(99);
    expect(Object.keys(read).sort()).toEqual(['extension', 'hash', 'id', 'name', 'origin', 'runtime', 'waiting']);
    const t = page();
    t.question.prompt({ ...PROMPT, id: 'nope' });
    expect(t.question.asking()).toBe(false);
  });

  it('does nothing each frame while no question is up', () => {
    const t = page();
    let asked = 0;
    const idle = createScriptQuestion({
      scene: t.scene,
      head: () => {
        asked++;
        return { pos: head.clone(), forward: forward.clone() };
      },
      send: () => true,
      say: () => {},
    });
    for (let i = 0; i < 100; i++) idle.update();
    expect(asked).toBe(0);
  });
});

describe('what an agent builds', () => {
  /** A look-alike in the set agents' windows are in: the same words, the same buttons, the same id. */
  function lookAlike(windows: UiWindows, pressed: string[]): void {
    windows.show(
      'script',
      Window('Your approval', [Title('Let this script run on your computer?', 'warn'), Text('Script: extensions/shared/tidy.lua'), Button('Do not run it', () => pressed.push('no'), 'primary'), Button('Run it', () => pressed.push('yes'), 'danger')]),
      { head: head.clone(), forward: forward.clone(), place: 'front' },
    );
  }

  it('cannot make, change or close the question: its windows are another set', () => {
    const t = page();
    const agents = new UiWindows();
    t.scene.add(agents.group);
    t.question.prompt(PROMPT);
    t.frames(ARM_MS);
    const pressed: string[] = [];
    lookAlike(agents, pressed);
    // The same id in the agents' set is another window: the question is as it was.
    expect(texts(t.question.question).join('\n')).toContain('NOT sandboxed');
    expect(agents.close('script')).toBe(true);
    expect(t.question.question.has('script')).toBe(true);
    // And it cannot have the frame or the layer: those are of the set, not of the content.
    lookAlike(agents, pressed);
    const theirs = windowOf(agents).mesh;
    expect(theirs.renderOrder).not.toBe(LAYERS.approval);
    expect(depthTested(windowOf(agents))).toBe(true);
    expect(JSON.stringify(Window('x', []))).not.toContain('approval');
  });

  it('cannot cover it: the pointer goes to the question first, however near a look-alike stands', () => {
    const t = page();
    const agents = new UiWindows();
    t.scene.add(agents.group);
    const pressed: string[] = [];
    lookAlike(agents, pressed);
    // The look-alike is pulled right up to the player's face, between them and the question.
    windowOf(agents).group.position.lerp(head, 0.6);
    t.question.prompt(PROMPT);
    t.frames(ARM_MS);
    const scene = new PanelStack(() => [agents], t.question.question);
    const ray = rayAt(t.question.question, 'Do not run it');
    expect(scene.covers(...ray)).toBe(true);
    press(t, 'Do not run it', scene);
    expect(pressed).toEqual([]);
    expect(t.sent).toEqual([{ id: PROMPT.id, hash: HASH, runtime: 'lua', run: false }]);
  });

  it('answers nothing with a look-alike: its buttons are its own', () => {
    const t = page();
    const agents = new UiWindows();
    t.scene.add(agents.group);
    const pressed: string[] = [];
    t.question.prompt(PROMPT);
    t.frames(ARM_MS);
    // The player closed the real one to decide later; only the look-alike is left to press.
    t.question.question.close('script', true);
    lookAlike(agents, pressed);
    const scene = new PanelStack(() => [agents], t.question.question);
    for (const label of ['Run it', 'Do not run it']) {
      const window = windowOf(agents);
      const index = contentOf(window).children.filter((e) => e.type === 'Button').findIndex((b) => (b as { label: string }).label === label);
      const rect = window.rectOf(index)!;
      const local = new THREE.Vector3(((rect.x + rect.w / 2) / window.size.widthPx - 0.5) * window.mesh.scale.x, (0.5 - (rect.y + rect.h / 2) / window.heightPx) * window.mesh.scale.y, 0);
      window.group.updateMatrixWorld(true);
      const ray: [THREE.Vector3, THREE.Vector3] = [head.clone(), window.group.localToWorld(local).sub(head).normalize()];
      scene.aim(...ray);
      scene.press();
      scene.aim(...ray);
      scene.release();
    }
    expect(pressed).toEqual(['yes', 'no']);
    expect(t.sent).toEqual([]);
  });
});

describe('who can reach the answer', () => {
  const sources = import.meta.glob<string>(['../**/*.ts', '../**/*.js', '!../**/*.test.ts', '!../**/*.testhelper.ts'], { query: '?raw', import: 'default', eager: true });
  const users = (needle: string): string[] =>
    Object.entries(sources)
      .filter(([, text]) => text.includes(needle))
      .map(([path]) => (path.startsWith('./') ? `approval/${path.slice(2)}` : path.replace('../', '')))
      .sort();

  it('is the two buttons alone: nothing else in the page sends the answer', () => {
    // What the question hands out has nothing that answers.
    const t = page();
    expect(Object.keys(t.question).sort()).toEqual(['asking', 'dispose', 'gone', 'group', 'hold', 'prompt', 'question', 'update']);
    // The frame is written in one place, sent through one function, which one caller has.
    expect(users('script.answer')).toEqual(['world/agentLink.ts', 'world/bridgeV2.ts']);
    // The Minimal Bridge's link refuses every answer (it asks no such question), and the router in front of
    // both links only passes a call on.
    expect(users('answerScript')).toEqual(['approval/ownerQuestions.ts', 'minimalBridge/adapter.ts', 'world/agentLink.ts', 'world/bridgeRouter.ts']);
    expect(users('createScriptQuestion')).toEqual(['approval/ownerQuestions.ts', 'approval/scriptQuestion.ts']);
    // Neither the rule scripts' sandbox nor what draws agents' panels and windows knows of it.
    for (const path of Object.keys(sources)) {
      if (!/^\.\.\/(world\/rules|agentUi|ui|games)\//.test(path)) continue;
      expect(sources[path], path).not.toMatch(/script\.answer|answerScript|scriptQuestion|script_approval/);
    }
    // No op an agent can call is about it.
    expect(users('script_approval')).toEqual(['world/agentLink.ts']);
  });
});
