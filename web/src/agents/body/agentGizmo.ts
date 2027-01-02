import * as THREE from 'three';
import { soundLevels } from '../../audio/soundLevels.ts';
import type { TalkChoice } from '../talks/types.ts';
import type { Movable, ThingOption } from '../../ui/movable.ts';
import { PALETTE } from '../../ui/theme.ts';
import { WORLD_BOUNDS_M, type WorldActorState } from '../../world/types.ts';

/**
 * An agent's gizmo (place/arranger.ts): it stands over the body, so that one place is where one looks to see
 * that an agent wants something, to carry it elsewhere and to tell it things. Here: what it wears and what its
 * menu offers. Who those agents are and what the choices do is the caller's (agentWindows.ts).
 */

/** Around the eyes, what a ray has to meet for the gizmo to show. */
const BODY_M = 0.19;
const UP = new THREE.Vector3(0, 1, 0);

/** What the menu of one agent has to say now. A choice that is not there for this agent is left out. */
export interface AgentChoices {
  name: string;
  state: Exclude<WorldActorState, 'looking'>;
  paused?: boolean;
  stop?(): void;
  resume?(): void;
  conversation: { open: boolean; toggle(): void };
  /** Its conversations with other personas, each in a panel of its own. */
  talks?: readonly TalkChoice[];
  callHere(): void;
  /** The panel the agent wrote itself. */
  panel?: { open: boolean; unread: boolean; toggle(): void };
  persona?: {
    outdated?: boolean;
    edit(): void;
    instances?(): void;
    refresh?(): void;
  };
  putAway(): void;
}

const STATES: Record<AgentChoices['state'], string> = { idle: 'Waiting for you.', working: 'Working.', asking: 'Asks you something.' };

export function agentOptions(a: AgentChoices, sound: readonly ThingOption[] = []): ThingOption[] {
  const { conversation, panel, persona } = a;
  const baseState = a.paused ? 'Paused.' : STATES[a.state];
  const stateLabel = persona?.outdated ? `${baseState} Outdated.` : baseState;
  const manageOptions: ThingOption[] = [
    ...(persona?.refresh
      ? [{ kind: 'button', id: 'manage-refresh', label: 'Refresh instance…', style: 'primary', closes: true, press: () => persona.refresh?.() } as const]
      : []),
    ...(persona
      ? [{ kind: 'button', id: 'edit-persona', label: 'Edit persona ↗', closes: true, press: () => persona.edit() } as const]
      : []),
    ...(persona?.instances
      ? [{ kind: 'button', id: 'instances-persona', label: 'Instances & memory ↗', closes: true, press: () => persona.instances?.() } as const]
      : []),
    ...(a.talks?.length
      ? [
          {
            kind: 'menu',
            id: 'talks',
            label: 'Talks with personas',
            options: a.talks.map((t) => ({ kind: 'button', id: t.id, label: `${t.open ? 'Hide' : 'Show'} ${t.label}`, closes: true, press: () => t.toggle() }) as const),
          } as const,
        ]
      : []),
  ];
  return [
    { kind: 'note', id: 'state', label: stateLabel },
    { kind: 'button', id: 'talk', label: conversation.open ? 'Close chat' : 'Open chat', style: 'primary', closes: true, press: () => conversation.toggle() },
    ...(persona?.outdated && persona.refresh
      ? [{ kind: 'button', id: 'refresh-persona', label: `↻ Refresh ${a.name}`, style: 'primary', closes: true, press: () => persona.refresh?.() } as const]
      : []),
    { kind: 'button', id: 'come', label: 'Call here', closes: true, press: () => a.callHere() },
    ...(a.stop ? [{ kind: 'button', id: 'stop', label: 'Stop', style: 'danger', closes: true, press: () => a.stop?.() } as const] : []),
    ...(a.resume ? [{ kind: 'button', id: 'resume', label: 'Resume', style: 'primary', closes: true, press: () => a.resume?.() } as const] : []),
    ...(panel
      ? [{ kind: 'button', id: 'panel', label: panel.open ? 'Close panel' : panel.unread ? '● Open panel' : 'Open panel', closes: true, press: () => panel.toggle() } as const]
      : []),
    ...(manageOptions.length > 0 ? [{ kind: 'menu', id: 'manage', label: 'Manage instance', options: manageOptions } as const] : []),
    ...sound,
    { kind: 'button', id: 'away', label: 'Put away', style: 'danger', closes: true, press: () => a.putAway() },
  ];
}

export interface AgentGizmoBody {
  /** The key of the agent this is the body of. */
  key: string;
  /** Its puppet now, or null. */
  pose(): { pos: readonly number[]; rot: readonly number[] } | null;
  put(pos: [number, number, number], rot: [number, number, number, number]): void;
  /** Where the gizmo stands: above the name and what the body says. */
  spot(): [number, number, number] | null;
  /** `near`: shown without being pointed at. */
  sign(): { asking: boolean; near: boolean };
  choices(): AgentChoices;
  /** Its menu was opened: this is the one meant. */
  chosen(): void;
}

export const agentGizmoKey = (key: string): string => `agent:${key}`;

export function agentMovable(body: AgentGizmoBody): Movable {
  const ray = new THREE.Ray();
  const sphere = new THREE.Sphere(new THREE.Vector3(), BODY_M);
  const hit = new THREE.Vector3();
  const turned = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const at = (out: THREE.Vector3): THREE.Vector3 => {
    const pose = body.pose();
    return pose ? out.fromArray(pose.pos) : out;
  };
  const within = (n: number): number => Math.min(WORLD_BOUNDS_M, Math.max(-WORLD_BOUNDS_M, n));
  return {
    key: agentGizmoKey(body.key),
    get title() {
      return body.choices().name;
    },
    // Both players see a body, and its place goes with the puppet itself.
    sharing: 'seen',
    lift: 0,
    intersect(origin, direction) {
      if (!body.pose()) return null;
      at(sphere.center);
      ray.set(origin, direction);
      return ray.intersectSphere(sphere, hit) ? hit.distanceTo(origin) : null;
    },
    top(out) {
      const spot = body.spot();
      return spot ? out.fromArray(spot) : at(out);
    },
    base: at,
    // A puppet looks along -Z, and what faces its player is turned by where its +Z goes.
    yaw() {
      const pose = body.pose();
      return pose ? euler.setFromQuaternion(turned.fromArray(pose.rot as number[]), 'YXZ').y + Math.PI : 0;
    },
    moveTo(to, yaw) {
      if (!body.pose()) return;
      turned.setFromAxisAngle(UP, yaw - Math.PI);
      body.put([within(to.x), within(to.y), within(to.z)], [turned.x, turned.y, turned.z, turned.w]);
    },
    sign() {
      const { asking, near } = body.sign();
      return { glyph: asking ? 'question' : 'talk', color: asking ? PALETTE.warn : PALETTE.accent, standing: near || asking };
    },
    opened: () => body.chosen(),
    options: () => agentOptions(body.choices(), soundLevels.options(agentGizmoKey(body.key))),
  };
}
