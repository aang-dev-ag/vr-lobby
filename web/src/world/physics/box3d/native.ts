/** Loads `box3d.wasm`, which `build.sh` makes, and gives its functions their types. What each does: `shim.c`. */

/** A pointer to a room of bodies in the engine. */
export type Room = number & { readonly room: unique symbol };

export interface Native {
  memory: WebAssembly.Memory;
  malloc(bytes: number): number;
  free(pointer: number): void;
  room_create(restitutionThreshold: number): Room;
  room_destroy(room: Room): void;
  room_gravity(room: Room, x: number, y: number, z: number): void;
  room_floor(room: Room, on: number, halfSize: number, halfThickness: number, friction: number): void;
  room_settle(room: Room, on: number): void;
  room_awake(room: Room): number;
  room_state(room: Room): number;
  room_flags(room: Room): number;
  room_events(room: Room): number;
  room_event_count(room: Room): number;
  room_step(room: Room, seconds: number, substeps: number): void;
  body_create(room: Room, slot: number, type: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): void;
  body_destroy(room: Room, slot: number): void;
  body_type(room: Room, slot: number, type: number): void;
  body_bullet(room: Room, slot: number, on: number): void;
  body_wake(room: Room, slot: number, on: number): void;
  body_is_awake(room: Room, slot: number): number;
  body_place(room: Room, slot: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): void;
  body_velocity(room: Room, slot: number, x: number, y: number, z: number, ax: number, ay: number, az: number): void;
  body_impulse(room: Room, slot: number, x: number, y: number, z: number): void;
  body_target(room: Room, slot: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number, seconds: number): void;
  body_read(room: Room, slot: number): void;
  body_matter(
    room: Room, slot: number, mass: number, friction: number, restitution: number,
    linearDamping: number, angularDamping: number, gravityScale: number,
  ): void;
  body_rolling(room: Room, slot: number, resistance: number): void;
  shape_box(room: Room, slot: number, sensor: number, hx: number, hy: number, hz: number): void;
  shape_sphere(room: Room, slot: number, sensor: number, radius: number): void;
  shape_capsule(
    room: Room, slot: number, sensor: number,
    x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, radius: number,
  ): void;
  shape_hull(room: Room, slot: number, sensor: number, points: number, count: number): number;
}

/** Floats per slot in `room_state`: position 3, rotation 4, linear velocity 3, angular velocity 3. */
export const STATE_FLOATS = 13;
/** Numbers per event in `room_events`: kind, slot, slot. */
export const EVENT_INTS = 3;
export const EVENT = { contactEnd: 0, sensorEnd: 1, contactBegin: 2, sensorBegin: 3 } as const;
/** Bits of `room_flags`. */
export const MOVED = 1;
export const FELL_ASLEEP = 2;
export const BODY_TYPE = { fixed: 0, kinematic: 1, dynamic: 2 } as const;

interface NodeLike {
  getBuiltinModule?(name: 'node:fs'): { readFileSync(url: URL): Uint8Array<ArrayBuffer> };
}

async function bytes(): Promise<BufferSource> {
  const url = new URL('./box3d.wasm', import.meta.url);
  // Under Node, as in the tests, `fetch` reads no files.
  const node = (globalThis as { process?: NodeLike }).process;
  if (url.protocol === 'file:' && node?.getBuiltinModule) return node.getBuiltinModule('node:fs').readFileSync(url);
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`box3d.wasm: ${answer.status}`);
  return answer.arrayBuffer();
}

export async function loadNative(): Promise<Native> {
  const { instance } = await WebAssembly.instantiate(await bytes(), {
    env: { emscripten_notify_memory_growth: () => {} },
    // The engine's own clock and its messages, neither of which anybody reads.
    wasi_snapshot_preview1: { clock_time_get: () => 0, fd_write: () => 0 },
  });
  // A copy, since the exports themselves are frozen and a test could not watch them.
  const native = { ...instance.exports } as unknown as Native & { _initialize(): void };
  native._initialize();
  return native;
}
