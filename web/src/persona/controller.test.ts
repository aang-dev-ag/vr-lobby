import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { ARM_MS, createPersonas } from './controller.ts';
import type { PageMessage, Prompt } from '../world/bridgeV2.ts';
import type { UiContent, UiElement } from '../ui/elements.ts';

/** The windows without their canvases: what each one holds, to be pressed by hand. */
const shown = vi.hoisted(() => new Map<string, { content: unknown; onClose?: () => void }>());
vi.mock('../ui/windows.ts', () => ({
  UiWindows: class {
    group = {};
    update(): void {}
    show(name: string, content: unknown, options: { onClose?: () => void }): void {
      shown.set(name, { content, ...(options.onClose ? { onClose: options.onClose } : {}) });
    }
    has = (name: string): boolean => shown.has(name);
    close = (name: string): void => void shown.delete(name);
  },
}));

const buttons = (elements: readonly UiElement[]): Array<{ label: string; press?: (() => void) | undefined }> =>
  elements.flatMap((e) => (e.type === 'Button' ? [e] : 'children' in e ? buttons(e.children as UiElement[]) : []));
const press = (window: string, label: string): void => {
  const button = buttons((shown.get(window)!.content as UiContent).children).find((b) => b.label === label);
  button?.press?.();
};

async function page() {
  shown.clear();
  const sent: PageMessage[] = [];
  let time = 0;
  const personas = createPersonas({
    scene: { add: () => {} } as unknown as THREE.Scene,
    head: () => ({ pos: new THREE.Vector3(), forward: new THREE.Vector3(0, 0, -1) }),
    key: Promise.resolve({ publicKey: 'k', id: 'me', sign: async () => '' }),
    storage: null,
    field: { open: () => {}, close: () => {}, element: () => null },
    sendPeer: () => {},
    fingerprints: () => [],
    friendName: () => 'Ann',
    sendBridge: (frame) => sent.push(frame) > 0,
    say: () => {},
    now: () => time,
  });
  await personas.ready;
  personas.bridge(true);
  personas.frame({
    type: 'persona.offers',
    offers: { agents: [{ id: 'oc', name: 'OpenCode', models: [] }], voices: [], mcp: [], room_tools: [] },
  });
  return { personas, sent, pass: (ms: number): void => {
    time += ms;
    personas.update();
  } };
}

const PROMPT: Prompt = { id: 1, kind: 'persona', title: 'Allow Riddler?', lines: [], detail: '', warnings: [] };

describe('the persona windows', () => {
  it('keeps a new persona while there is no friend to send it to', async () => {
    const t = await page();
    t.personas.open();
    press('personas', 'New persona');
    expect(t.personas.store.list()).toHaveLength(1);
  });

  it('takes a yes only from its own button, and only once it has been on screen a moment', async () => {
    const t = await page();
    const answers = (): PageMessage[] => t.sent.filter((f) => f.type === 'persona.answer');
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    const labels = buttons((shown.get('approval')!.content as UiContent).children).map((b) => b.label);
    for (const label of labels) press('approval', label);
    expect(answers()).toEqual([]);
    t.pass(ARM_MS);
    press('approval', labels.find((l) => l.startsWith('Allow'))!);
    expect(answers()).toEqual([expect.objectContaining({ id: 1, allow: true })]);
    expect(shown.has('approval')).toBe(false);
  });

  it('takes closing the question as a no', async () => {
    const t = await page();
    t.personas.frame({ type: 'persona.prompt', prompt: PROMPT });
    shown.get('approval')!.onClose!();
    expect(t.sent.filter((f) => f.type === 'persona.answer')).toEqual([expect.objectContaining({ id: 1, allow: false })]);
  });
});

describe('several personas at once', () => {
  it('stops the one whose button is pressed', async () => {
    const t = await page();
    t.personas.open();
    press('personas', 'New persona');
    press('personas', 'Back');
    press('personas', 'New persona');
    const [first, second] = t.personas.store.list();
    t.personas.frame({
      type: 'persona.state',
      running: [first!, second!].map((p, i) => ({ id: p.id, name: p.name, rev: p.rev, convo: `c${i}` })),
      approvals: [],
    });
    t.personas.actions.open({ at: 'edit', id: second!.id });
    press('personas', 'Stop it');
    expect(t.sent.filter((f) => f.type === 'persona.stop')).toEqual([{ type: 'persona.stop', persona_id: second!.id }]);
  });
});
