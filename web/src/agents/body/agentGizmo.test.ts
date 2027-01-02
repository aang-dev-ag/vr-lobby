import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { agentMovable, agentOptions, type AgentChoices } from './agentGizmo.ts';

const choices = (more: Partial<AgentChoices> = {}): AgentChoices => ({
  name: 'Builder',
  state: 'idle',
  conversation: { open: false, toggle: () => {} },
  callHere: () => {},
  putAway: () => {},
  ...more,
});
const ids = (a: AgentChoices): string[] => agentOptions(a).map((o) => o.id);

describe('an agent’s menu', () => {
  it('offers streamlined top-level controls and puts instance management under its submenu', () => {
    expect(ids(choices())).toEqual(['state', 'talk', 'come', 'away']);
    const withPanel = choices({ panel: { open: false, unread: true, toggle: () => {} } });
    expect(ids(withPanel)).toEqual(['state', 'talk', 'come', 'panel', 'away']);

    const paused = agentOptions(choices({ paused: true, resume: () => {} }));
    expect(paused[0]).toMatchObject({ kind: 'note', id: 'state', label: 'Paused.' });
    expect(paused.map((o) => o.id)).toContain('resume');

    const active = agentOptions(choices({ state: 'working', stop: () => {} }));
    expect(active.map((o) => o.id)).toContain('stop');

    const withPersona = agentOptions(choices({ persona: { edit: () => {}, instances: () => {}, refresh: () => {} } }));
    expect(withPersona.map((o) => o.id)).toEqual(['state', 'talk', 'come', 'manage', 'away']);
    const manage = withPersona.find((o) => o.id === 'manage');
    expect(manage?.kind === 'menu' && manage.options.map((o) => o.id)).toEqual(['manage-refresh', 'edit-persona', 'instances-persona']);

    const outdatedPersona = agentOptions(choices({ persona: { outdated: true, edit: () => {}, instances: () => {}, refresh: () => {} } }));
    expect(outdatedPersona.map((o) => o.id)).toEqual(['state', 'talk', 'refresh-persona', 'come', 'manage', 'away']);
    expect(outdatedPersona[0]).toMatchObject({ kind: 'note', id: 'state', label: 'Waiting for you. Outdated.' });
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
