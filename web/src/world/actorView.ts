import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { LAYERS } from '../ui/layers.ts';
import { Tag, type TagContent } from '../ui/tag.ts';
import { PALETTE } from '../ui/theme.ts';
import type { IconKind } from './bodyTouch.ts';
import { handsOf } from './actors.ts';
import type { WorldActor, WorldActorState } from './types.ts';

/**
 * Draws the puppets (actors.ts): a head with a visor and two lit eyes, a body that tapers off below it, the name
 * above. Made to look like a machine, so that nobody takes one for a player. One that is an agent's body is
 * full size and light; one that is nobody's body is smaller and grey. A collar and the top of the body are in the
 * colour of the player it belongs to, as its name is. Two hands float by its sides, or where they are held out.
 * The eyes say what it does: still when idle, pulsing while its agent works, another colour while that asks, bright
 * when a picture is taken from them.
 */

/** Whose it is: this player's in the colour of their pointer, the friend's in that of their avatar. */
const OWNER = { own: { hex: 0x4cc9f0, css: PALETTE.own }, their: { hex: 0xa78bfa, css: PALETTE.friend } } as const;

const HEAD_M = 0.1;
/** Around the eyes, what a ray has to meet to point at one. */
const HIT_M = 0.19;
const NAME_GAP_M = 0.2;
/** The talk icon: how wide, how far above what else is over the head, and what a ray has to meet to point at it. */
const ICON_M = 0.1;
const ICON_GAP_M = 0.05;
const ICON_HIT_M = 0.075;
const SAID_MS = 8000;
/** A name, and what is said: how high a letter is, and where lines break. */
const NAME = { size: 0.04, wrapEm: 16, maxLines: 8, layer: LAYERS.nameplate } as const;
const SAID = { size: 0.034, wrapEm: 22, maxLines: 8 } as const;
const SIGNS: Record<IconKind, TagContent> = {
  talk: { glyph: 'talk', color: PALETTE.accent },
  open: { glyph: 'cross', color: PALETTE.accent },
  asks: { glyph: 'question', color: PALETTE.warn },
};

/** The shell's glow while its agent is being spoken to. */
const HEARS = 0x2f7fb0;

const EYES: Record<WorldActorState, number> = { idle: 0x7fe3ff, working: 0xffc45c, asking: 0xff7ad9, looking: 0xffffff };

interface Figure {
  group: THREE.Group;
  eyes: THREE.MeshBasicMaterial;
  shell: THREE.MeshStandardMaterial;
  name: string;
  namePlate: Tag | null;
  said: { tag: Tag; untilMs: number } | null;
  hands: THREE.Mesh[];
  /** The talk icon over it, when one is shown. */
  icon: { kind: IconKind; mesh: THREE.Mesh } | null;
  /** Where the icon is, or would be: above the name and what it says. */
  iconAt: THREE.Vector3;
  /** The puppet's id among its side's, and whether that side is this player's. */
  id: string;
  own: boolean;
  agent: boolean;
}

export class ActorView implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly figures = new Map<string, Figure>();
  private readonly head = new THREE.SphereGeometry(HEAD_M, 20, 14);
  private readonly visor = new THREE.SphereGeometry(HEAD_M * 1.02, 20, 8, 0, Math.PI * 2, Math.PI * 0.36, Math.PI * 0.2);
  private readonly eye = new THREE.SphereGeometry(HEAD_M * 0.16, 10, 8);
  /** Closed: from above one looks onto it, not into it. */
  private readonly body = new THREE.ConeGeometry(HEAD_M * 1.25, 0.42, 16, 1, false);
  private readonly top = new THREE.CircleGeometry(HEAD_M * 1.25, 24);
  private readonly collar = new THREE.TorusGeometry(HEAD_M * 1.25, HEAD_M * 0.14, 8, 28);
  private readonly hand = new THREE.SphereGeometry(HEAD_M * 0.38, 12, 10);
  private readonly mine = new THREE.MeshBasicMaterial({ color: OWNER.own.hex });
  private readonly friends = new THREE.MeshBasicMaterial({ color: OWNER.their.hex });
  private readonly dark = new THREE.MeshStandardMaterial({ color: 0x10161f, roughness: 0.35, metalness: 0.2 });
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(), HIT_M);
  private readonly ray = new THREE.Ray();
  private readonly hit = new THREE.Vector3();
  private aimed: string | null = null;
  private aimedAtIcon = false;
  private heard: string | null = null;
  private heardLive = false;
  private icons: ReadonlyMap<string, IconKind> = new Map();
  /** One sign of each kind, made when first shown; what is over a head is a copy of its mesh. */
  private readonly signs = new Map<IconKind, Tag>();

  /** `onPress`: the player pressed one of their own, or (`icon`) the talk icon over it; false when nothing came of it. */
  constructor(private readonly onPress: (id: string, icon: boolean) => boolean) {
    this.group.name = 'agent-actors';
  }

  /** `shown`: every puppet now. `viewer`: the eyes the names turn to, in the room frame. */
  update(shown: ReadonlyArray<{ actor: WorldActor; own: boolean }>, viewer: THREE.Vector3, nowMs: number): void {
    const seen = new Set<string>();
    for (const { actor, own } of shown) {
      const id = `${own ? 'own' : 'their'}:${actor.id}`;
      seen.add(id);
      let figure = this.figures.get(id);
      if (figure && figure.agent !== (actor.agent === true)) {
        this.drop(figure);
        figure = undefined;
      }
      figure ??= this.make(id, actor, own);
      figure.group.position.fromArray(actor.pos);
      figure.group.quaternion.fromArray(actor.rot);
      const pulse = actor.state === 'working' ? 0.6 + 0.4 * Math.sin(nowMs / 160) : 1;
      figure.eyes.color.setHex(EYES[actor.state]).multiplyScalar(pulse);
      figure.shell.emissive.setHex(!own ? 0x000000 : actor.id === this.heard && this.heardLive ? HEARS : actor.id === this.aimed || actor.id === this.heard ? 0x1c3a52 : 0x000000);
      if (figure.name !== actor.name) this.rename(figure, actor.name);
      handsOf(actor).forEach((at, i) => figure.hands[i].position.fromArray(at));
      let y = actor.pos[1] + NAME_GAP_M;
      for (const tag of [figure.namePlate, figure.said?.tag]) {
        if (!tag?.height) continue;
        tag.mesh.position.set(actor.pos[0], y + tag.height / 2, actor.pos[2]);
        tag.face(viewer);
        y += tag.height + 0.02;
      }
      if (figure.said && nowMs >= figure.said.untilMs) this.unsay(figure);
      figure.iconAt.set(actor.pos[0], y + ICON_GAP_M + ICON_M / 2, actor.pos[2]);
      this.showIcon(figure, own ? (this.icons.get(actor.id) ?? null) : null);
      figure.icon?.mesh.position.copy(figure.iconAt);
      figure.icon?.mesh.lookAt(viewer);
    }
    for (const [id, figure] of this.figures) {
      if (seen.has(id)) continue;
      this.figures.delete(id);
      this.drop(figure);
    }
  }

  /** Which of this player's puppets have a talk icon over them, and which one. Shown at the next `update`. */
  setIcons(icons: ReadonlyMap<string, IconKind>): void {
    this.icons = icons;
  }

  /** Where the icon of one of this player's puppets is, or would be. Null when it is not drawn. */
  iconPoint(id: string): [number, number, number] | null {
    const at = this.figures.get(`own:${id}`)?.iconAt;
    return at ? [at.x, at.y, at.z] : null;
  }

  private showIcon(figure: Figure, kind: IconKind | null): void {
    if (figure.icon?.kind === kind) return;
    figure.icon?.mesh.removeFromParent();
    figure.icon = null;
    if (kind === null) return;
    let sign = this.signs.get(kind);
    if (!sign) {
      sign = new Tag({ size: ICON_M, px: 128, face: 'disc' });
      sign.show(SIGNS[kind]);
      this.signs.set(kind, sign);
    }
    const mesh = sign.mesh.clone();
    this.group.add(mesh);
    figure.icon = { kind, mesh };
  }

  /** What one of this player's puppets says, over its head for a while. False when it is not drawn. */
  say(id: string, text: string, nowMs: number): boolean {
    const figure = this.figures.get(`own:${id}`);
    if (!figure) return false;
    this.unsay(figure);
    const tag = new Tag(SAID);
    if (tag.show({ text })) {
      figure.said = { tag, untilMs: nowMs + SAID_MS };
      this.group.add(tag.mesh);
    } else tag.dispose();
    return true;
  }

  /**
   * This player's puppet that hears them: lit softly while it is the one the talk control would address (it is
   * faced), and brightly (`live`) for as long as the control is held to it. Null: none.
   */
  setHeard(id: string | null, live: boolean): void {
    this.heard = id;
    this.heardLive = live;
  }

  // --- The pointer: only this player's own are pointed at, to choose the one that is talked to.

  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.nearest(origin, direction)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const hit = this.nearest(origin, direction);
    this.aimed = hit?.id ?? null;
    this.aimedAtIcon = hit?.icon ?? false;
    return hit?.dist ?? null;
  }

  clearAim(): void {
    this.aimed = null;
  }

  press(): boolean {
    return this.aimed !== null && this.onPress(this.aimed, this.aimedAtIcon);
  }

  release(): void {}

  scroll(): void {}

  /** This player's puppet the pointer is on now, if any. */
  get aimedId(): string | null {
    return this.aimed;
  }

  /** This player's puppet as drawn, to leave out of the picture taken from its eyes. */
  objectsOf(id: string): THREE.Object3D[] {
    const figure = this.figures.get(`own:${id}`);
    return figure ? [figure.group, ...figure.hands] : [];
  }

  dispose(): void {
    for (const figure of this.figures.values()) this.drop(figure);
    this.figures.clear();
    for (const g of [this.head, this.visor, this.eye, this.body, this.top, this.collar, this.hand]) g.dispose();
    for (const m of [this.dark, this.mine, this.friends]) m.dispose();
    for (const sign of this.signs.values()) sign.dispose();
    this.group.removeFromParent();
  }

  private nearest(origin: THREE.Vector3, direction: THREE.Vector3): { id: string; dist: number; icon: boolean } | null {
    this.ray.set(origin, direction);
    let best: { id: string; dist: number; icon: boolean } | null = null;
    for (const figure of this.figures.values()) {
      // Only an agent's body is something to point at: it is how the player says "you".
      if (!figure.own || !figure.agent) continue;
      for (const [center, radius] of [[figure.group.position, HIT_M], ...(figure.icon ? [[figure.iconAt, ICON_HIT_M] as const] : [])] as const) {
        this.sphere.center.copy(center);
        this.sphere.radius = radius;
        if (!this.ray.intersectSphere(this.sphere, this.hit)) continue;
        const dist = this.hit.distanceTo(origin);
        if (!best || dist < best.dist) best = { id: figure.id, dist, icon: radius === ICON_HIT_M };
      }
    }
    return best;
  }

  private make(id: string, actor: WorldActor, own: boolean): Figure {
    const group = new THREE.Group();
    const agent = actor.agent === true;
    // A puppet that is nobody's body is grey and smaller.
    const shell = new THREE.MeshStandardMaterial({ color: agent ? 0xdfe6ee : 0x8d97a3, roughness: 0.5, metalness: 0.1 });
    if (!agent) group.scale.setScalar(0.75);
    const eyes = new THREE.MeshBasicMaterial({ color: EYES.idle });
    group.add(new THREE.Mesh(this.head, shell), new THREE.Mesh(this.visor, this.dark));
    for (const side of [-1, 1]) {
      const eye = new THREE.Mesh(this.eye, eyes);
      // -Z is where it looks.
      eye.position.set(side * HEAD_M * 0.36, HEAD_M * 0.08, -HEAD_M * 0.95);
      group.add(eye);
    }
    const body = new THREE.Mesh(this.body, shell);
    body.rotation.x = Math.PI;
    body.position.y = -HEAD_M - 0.25;
    group.add(body);
    // Whose it is, to be seen from every side and from above: a ring round the top of the body, and its lid.
    const owner = own ? this.mine : this.friends;
    for (const geometry of [this.top, this.collar]) {
      const mark = new THREE.Mesh(geometry, owner);
      mark.rotation.x = -Math.PI / 2;
      mark.position.y = body.position.y + 0.21 + (geometry === this.top ? 0.001 : 0);
      group.add(mark);
    }
    // Hands are where they are in the room, not where the head turns them.
    const hands = [0, 1].map(() => new THREE.Mesh(this.hand, shell));
    for (const hand of hands) {
      if (!agent) hand.scale.setScalar(0.75);
      this.group.add(hand);
    }
    const figure: Figure = { group, eyes, shell, name: '', namePlate: null, said: null, hands, icon: null, iconAt: new THREE.Vector3(), id: actor.id, own, agent };
    this.figures.set(id, figure);
    this.group.add(group);
    return figure;
  }

  private rename(figure: Figure, name: string): void {
    figure.name = name;
    figure.namePlate ??= new Tag(NAME);
    figure.namePlate.show({ text: name, color: OWNER[figure.own ? 'own' : 'their'].css });
    this.group.add(figure.namePlate.mesh);
  }

  private unsay(figure: Figure): void {
    figure.said?.tag.dispose();
    figure.said = null;
  }

  private drop(figure: Figure): void {
    figure.group.removeFromParent();
    for (const hand of figure.hands) hand.removeFromParent();
    figure.eyes.dispose();
    figure.shell.dispose();
    figure.namePlate?.dispose();
    this.unsay(figure);
    figure.icon?.mesh.removeFromParent();
  }
}
