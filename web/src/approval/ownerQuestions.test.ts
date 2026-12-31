/** The questions as the page holds them: the script's code loads only when a bridge first asks. */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { ScriptAnswer, ScriptPrompt } from '../world/bridgeV2.ts';
import { createOwnerQuestions } from './ownerQuestions.ts';

const PROMPT: ScriptPrompt = { id: 'c'.repeat(32), name: 'extensions/shared/tidy.lua', extension: 'shared', origin: 'elsewhere (a shared pack)', runtime: 'lua', hash: 'd'.repeat(64), waiting: 0 };

function page() {
  const sent: ScriptAnswer[] = [];
  const said: string[] = [];
  const scene = new THREE.Scene();
  // The persona door asks for the page's body to put a text field into; nothing here opens one.
  vi.stubGlobal('document', { body: {} });
  const made = createOwnerQuestions({
    stage: { scene, getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) }) },
    peer: () => null,
    link: () => ({ sendPersona: () => false, listen: () => null, answerScript: (answer) => sent.push(answer) > 0 }),
    storage: null as never,
    friendName: () => 'Ann',
    bodyOf: () => undefined,
    say: (text) => said.push(text),
    friendAgentSays: () => {},
  });
  vi.unstubAllGlobals();
  return { ...made, sent, said, scene };
}

/** Until what the page loads by itself has arrived. */
const loaded = (): Promise<void> => vi.dynamicImportSettled();

describe('the questions only the player answers', () => {
  it('puts nothing into the room and does nothing each frame until a bridge asks about a script', async () => {
    const t = page();
    const before = t.scene.children.length;
    for (let i = 0; i < 10; i++) t.questions.update();
    t.questions.link.onScriptPrompt(null);
    await loaded();
    expect(t.scene.children.length).toBe(before);
    expect(t.questions.groups()).toEqual([]);
    expect(t.questions.question.intersect(new THREE.Vector3(0, 1.6, 0), new THREE.Vector3(0, 0, -1))).toBeNull();
  });

  it('shows the script question when the bridge asks, leaves it out of agents pictures, and takes it away with the bridge', async () => {
    const t = page();
    t.questions.link.onScriptPrompt(PROMPT);
    await loaded();
    expect(t.said).toEqual(['A script needs your OK: it is not sandboxed.']);
    const [group] = t.questions.groups();
    expect(group).toBeDefined();
    expect(group!.children).toHaveLength(1);
    // Straight ahead of the player, and the scene's pointer meets it first.
    expect(t.questions.question.intersect(new THREE.Vector3(0, 1.6, 0), new THREE.Vector3(0, 0, -1))).not.toBeNull();
    t.questions.link.onScriptPrompt(null);
    expect(group!.children).toHaveLength(0);
    expect(t.sent).toEqual([]);
  });

  it('keeps a question that came while the code was loading, and none that was taken back meanwhile', async () => {
    const t = page();
    t.questions.link.onScriptPrompt(PROMPT);
    t.questions.link.onScriptPrompt(null);
    await loaded();
    expect(t.questions.groups()[0]!.children).toHaveLength(0);
    const u = page();
    u.questions.link.onScriptPrompt(PROMPT);
    u.questions.link.onScriptPrompt({ ...PROMPT, id: 'e'.repeat(32), name: 'extensions/shared/next.lua' });
    await loaded();
    expect(u.questions.groups()[0]!.children).toHaveLength(1);
  });
});
