import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { agentMovable, agentOptions, type AgentChoices } from './agentGizmo.ts';

const choices = (more: Partial<AgentChoices> = {}): AgentChoices => ({
  name: 'Builder',
  state: 'idle',
  conversation: { open: false, toggle: () => {} },
  callHere: () => {},
  thoughts: { on: false, set: () => {} },
  log: { on: false, set: () => {} },
  putAway: () => {},
  ...more,
});
const ids = (a: AgentChoices): string[] => agentOptions(a).map((o) => o.id);

describe('an agent’s menu', () => {
  it('offers what there is for this agent, with the conversation’s settings under a menu of their own', () => {
    expect(ids(choices())).toEqual(['state', 'talk', 'come', 'conversation', 'away']);
    const all = choices({
      panel: { open: false, unread: true, toggle: () => {} },
      newAgent: () => {},
      shared: { on: false, set: () => {} },
      desktop: { has: false, open: () => {} },
    });
    expect(ids(all)).toEqual(['state', 'talk', 'come', 'panel', 'conversation', 'new', 'away']);
    const under = agentOptions(all).find((o) => o.kind === 'menu');
    expect(under?.kind === 'menu' && under.options.map((o) => o.id)).toEqual(['thoughts', 'log', 'friend', 'desktop']);

    const paused = agentOptions(choices({ paused: true, resume: () => {} }));
    expect(paused[0]).toMatchObject({ kind: 'note', id: 'state', label: 'Paused.' });
    expect(paused.map((o) => o.id)).toContain('resume');

    const active = agentOptions(choices({ state: 'working', stop: () => {} }));
    expect(active.map((o) => o.id)).toContain('stop');

    const withPersona = agentOptions(choices({ persona: { edit: () => {} } }));
    expect(withPersona.map((o) => o.id)).toEqual(['state', 'talk', 'come', 'edit-persona', 'conversation', 'away']);

    const outdatedPersona = agentOptions(choices({ persona: { edit: () => {}, refresh: () => {} } }));
    expect(outdatedPersona.map((o) => o.id)).toEqual(['state', 'talk', 'come', 'refresh-persona', 'edit-persona', 'conversation', 'away']);
  });
});

describe('an agent’s body by its gizmo', () => {
  function body(asking = false, near = false) {
    const pose = { pos: [0, 1.5, -1], rot: [0, 0, 0, 1] };
    const put = vi.fn((pos: number[], rot: number[]) => Object.assign(pose, { pos, rot }));
    const movable = agentMovable({ key: 'a1', pose: () => pose, put, spot: () => [0, 1.9, -1], sign: () => ({ asking, near }), choices: () => choices(), chosen: () => {} });
    return { movable, put };
  }

  it('wears the talk sign, or a question when it asks, and stands when the player is near or it asks', () => {
    expect(body().movable.sign!()).toMatchObject({ glyph: 'talk', standing: false });
    expect(body(false, true).movable.sign!()).toMatchObject({ glyph: 'talk', standing: true });
    expect(body(true).movable.sign!()).toMatchObject({ glyph: 'question', standing: true });
  });

  it('turns its eyes, not its back, to whoever carries it', () => {
    const { movable, put } = body();
    // Turned as a flat thing is whose front faces +Z, the body looks that way too.
    movable.moveTo(new THREE.Vector3(0, 1.5, -1), 0);
    const rot = put.mock.calls[0]![1] as [number, number, number, number];
    const eyes = new THREE.Vector3(0, 0, -1).applyQuaternion(new THREE.Quaternion(...rot));
    expect(eyes.z).toBeCloseTo(1);
    expect(Math.cos(movable.yaw())).toBeCloseTo(1);
  });
});
