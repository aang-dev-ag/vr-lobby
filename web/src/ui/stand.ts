import * as THREE from 'three';
import { PALETTE, SPACE, WINDOW_M, WINDOW_PX } from './theme.ts';

/**
 * What makes a panel stand on the floor: two posts up to its top, behind it, and a plain back, so that
 * nothing shows through it and no text reads backwards. About the panel's middle, which is `middleY`
 * above the floor.
 */

const POST_M = 0.04;

export interface Stand {
  group: THREE.Group;
  dispose(): void;
}

export function makeStand(widthM: number, heightM: number, middleY: number, cornerM = (SPACE.panelRadius / WINDOW_PX) * WINDOW_M): Stand {
  const group = new THREE.Group();
  group.name = 'ui-stand';
  const back = new THREE.Mesh(
    new THREE.ShapeGeometry(sheet(widthM, heightM, cornerM)),
    new THREE.MeshBasicMaterial({ color: PALETTE.board, toneMapped: false }),
  );
  back.position.z = -0.002;
  back.rotation.y = Math.PI;
  const height = middleY + heightM / 2;
  const post = new THREE.BoxGeometry(POST_M, height, POST_M);
  const wood = new THREE.MeshBasicMaterial({ color: PALETTE.post });
  for (const side of [-1, 1]) {
    const leg = new THREE.Mesh(post, wood);
    leg.position.set(side * (widthM / 2 - POST_M), height / 2 - middleY, -POST_M);
    group.add(leg);
  }
  group.add(back);
  return {
    group,
    dispose() {
      group.removeFromParent();
      back.geometry.dispose();
      back.material.dispose();
      post.dispose();
      wood.dispose();
    },
  };
}

/** A rectangle with round corners, about its middle. */
function sheet(width: number, height: number, radius: number): THREE.Shape {
  const x = width / 2 - radius;
  const y = height / 2 - radius;
  return new THREE.Shape()
    .absarc(x, y, radius, 0, Math.PI / 2, false)
    .absarc(-x, y, radius, Math.PI / 2, Math.PI, false)
    .absarc(-x, -y, radius, Math.PI, Math.PI * 1.5, false)
    .absarc(x, -y, radius, Math.PI * 1.5, Math.PI * 2, false);
}
