// The part of Box3D that the page uses, behind a few plain functions (see README.md beside this file).
//
// Bodies are named by a slot that the page chooses, from 0 up. What the page reads in every frame it reads
// from memory and not by calls: `state` holds for each slot where the body is and how it moves, and `events`
// the touches of the last step.
#include "box3d/box3d.h"

#include <emscripten.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define API EMSCRIPTEN_KEEPALIVE

// Per slot: position 3, rotation 4, linear velocity 3, angular velocity 3.
#define STATE_FLOATS 13
// Per event: kind, slot a, slot b.
#define EVENT_INTS 3
#define MAX_BODY_SHAPES 12

enum { CONTACT_END, SENSOR_END, CONTACT_BEGIN, SENSOR_BEGIN };
enum { MOVED = 1, FELL_ASLEEP = 2 };

// Settling (`room_settle`): a dynamic body slower than this for so long is made part of the scenery.
#define STILL_MPS 0.05f
#define STILL_RPS 0.1f
#define STILL_SEC 0.25f
// At most so many at once: each has its contacts made anew.
#define MAX_SETTLED_A_STEP 300
// Something at least this fast frees what lies within so many seconds of its way.
#define STIR_MPS 0.3f
#define STIR_SEC 0.05f
// How far beside it: a little, and more the faster it is, as it pushes what it hits into what is behind.
#define STIR_MARGIN 0.02f
#define STIR_MARGIN_PER_MPS 0.01f
#define STIR_MAX_MARGIN 0.5f

typedef struct {
  b3WorldId world;
  b3BodyId floor;
  b3BodyId* bodies;
  float* state;
  // What the last step did to each body: MOVED, FELL_ASLEEP.
  uint8_t* flags;
  // The slots whose flags are set.
  int* moved;
  int movedCount;
  int capacity;
  // Settling: whether it is on, which bodies are scenery now, and for how long the others were still.
  bool settling;
  uint8_t* settled;
  float* still;
  int* events;
  int eventCount;
  int eventCapacity;
} Room;

static void grow(Room* room, int slots) {
  if (slots <= room->capacity) return;
  int next = room->capacity ? room->capacity : 64;
  while (next < slots) next *= 2;
  int fresh = next - room->capacity;
  room->bodies = realloc(room->bodies, next * sizeof(b3BodyId));
  room->state = realloc(room->state, next * STATE_FLOATS * sizeof(float));
  room->flags = realloc(room->flags, next);
  room->moved = realloc(room->moved, next * sizeof(int));
  room->settled = realloc(room->settled, next);
  room->still = realloc(room->still, next * sizeof(float));
  memset(room->bodies + room->capacity, 0, fresh * sizeof(b3BodyId));
  memset(room->flags + room->capacity, 0, fresh);
  memset(room->settled + room->capacity, 0, fresh);
  memset(room->still + room->capacity, 0, fresh * sizeof(float));
  room->capacity = next;
}

// The slot is kept as user data, one higher, so that nothing (the floor) is 0.
static int slotOf(b3ShapeId shape) {
  return b3Shape_IsValid(shape) ? (int)(intptr_t)b3Shape_GetUserData(shape) - 1 : -1;
}

static void note(Room* room, int kind, b3ShapeId shapeA, b3ShapeId shapeB) {
  int a = slotOf(shapeA);
  int b = slotOf(shapeB);
  if (a < 0 || b < 0 || a == b) return;  // The floor, or a body removed since.
  if (room->eventCount == room->eventCapacity) {
    room->eventCapacity = room->eventCapacity ? room->eventCapacity * 2 : 256;
    room->events = realloc(room->events, room->eventCapacity * EVENT_INTS * sizeof(int));
  }
  int* out = room->events + EVENT_INTS * room->eventCount++;
  out[0] = kind;
  out[1] = a;
  out[2] = b;
}

// --- settling ---
//
// Box3D wakes everything that touches, so one shot at a pile of thousands has all of them simulated. In a room
// where this is on, what lies still becomes fixed, one body at a time, and is freed again when something fast
// comes near or when what it touched moves away.

static void release(Room* room, int slot) {
  if (!room->settled[slot]) return;
  room->settled[slot] = 0;
  room->still[slot] = 0;
  b3Body_SetType(room->bodies[slot], b3_dynamicBody);
}

// Also its velocity: a fixed body has none.
static void settle(Room* room, int slot) {
  room->settled[slot] = 1;
  b3Body_SetType(room->bodies[slot], b3_staticBody);
  memset(room->state + slot * STATE_FLOATS + 7, 0, 6 * sizeof(float));
  room->flags[slot] = 0;
}

typedef struct {
  Room* room;
  int count;
  int slots[1024];
} Found;

static bool find(b3ShapeId shape, void* context) {
  Found* found = context;
  int slot = slotOf(shape);
  if (slot >= 0 && found->room->settled[slot]) found->slots[found->count++] = slot;
  return found->count < 1024;
}

// Frees what lies round the body, and on its way for the next moment.
static void stir(Room* room, int slot) {
  b3AABB box = b3Body_ComputeAABB(room->bodies[slot]);
  b3Vec3 v = b3Body_GetLinearVelocity(room->bodies[slot]);
  b3Vec3 way = {v.x * STIR_SEC, v.y * STIR_SEC, v.z * STIR_SEC};
  float margin = b3MinFloat(STIR_MARGIN + STIR_MARGIN_PER_MPS * b3Length(v), STIR_MAX_MARGIN);
  box.lowerBound.x += b3MinFloat(way.x, 0) - margin;
  box.lowerBound.y += b3MinFloat(way.y, 0) - margin;
  box.lowerBound.z += b3MinFloat(way.z, 0) - margin;
  box.upperBound.x += b3MaxFloat(way.x, 0) + margin;
  box.upperBound.y += b3MaxFloat(way.y, 0) + margin;
  box.upperBound.z += b3MaxFloat(way.z, 0) + margin;
  Found found = {.room = room};
  b3World_OverlapAABB(room->world, box, b3DefaultQueryFilter(), find, &found);
  for (int i = 0; i < found.count; i++) release(room, found.slots[i]);
}

static float lengthOf(const float* v) { return sqrtf(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]); }

static void settleRoom(Room* room, float seconds) {
  b3ContactEvents contacts = b3World_GetContactEvents(room->world);
  for (int i = 0; i < contacts.endCount; i++) {
    int a = slotOf(contacts.endEvents[i].shapeIdA);
    int b = slotOf(contacts.endEvents[i].shapeIdB);
    // What merely settled beside it has ended its touches as well, but has not moved away.
    if (a >= 0 && room->settled[a] && b >= 0 && lengthOf(room->state + b * STATE_FLOATS + 7) > STILL_MPS) release(room, a);
    if (b >= 0 && room->settled[b] && a >= 0 && lengthOf(room->state + a * STATE_FLOATS + 7) > STILL_MPS) release(room, b);
  }
  int settledNow = 0;
  for (int i = 0; i < room->movedCount; i++) {
    int slot = room->moved[i];
    const float* state = room->state + slot * STATE_FLOATS;
    float speed = lengthOf(state + 7);
    if (speed > STIR_MPS) stir(room, slot);
    if (room->settled[slot] || b3Body_GetType(room->bodies[slot]) != b3_dynamicBody) continue;
    if (speed > STILL_MPS || lengthOf(state + 10) > STILL_RPS) room->still[slot] = 0;
    else room->still[slot] += seconds;
    if (room->still[slot] >= STILL_SEC && settledNow < MAX_SETTLED_A_STEP) {
      settle(room, slot);
      settledNow++;
    }
  }
}

API void room_settle(Room* room, int on) {
  if (room->settling == (on != 0)) return;
  room->settling = on != 0;
  int* asleep = malloc(room->capacity * sizeof(int));
  int count = 0;
  for (int slot = 0; slot < room->capacity; slot++) {
    if (!on) release(room, slot);
    else if (b3Body_IsValid(room->bodies[slot]) && b3Body_GetType(room->bodies[slot]) == b3_dynamicBody && !b3Body_IsAwake(room->bodies[slot])) asleep[count++] = slot;
  }
  // Looked for first: making one fixed wakes those it lay with.
  for (int i = 0; i < count; i++) settle(room, asleep[i]);
  free(asleep);
}

API Room* room_create(float restitutionThreshold) {
  b3WorldDef def = b3DefaultWorldDef();
  def.gravity = b3Vec3_zero;
  def.restitutionThreshold = restitutionThreshold;
  Room* room = calloc(1, sizeof(Room));
  room->world = b3CreateWorld(&def);
  return room;
}

API void room_destroy(Room* room) {
  b3DestroyWorld(room->world);
  free(room->bodies);
  free(room->state);
  free(room->flags);
  free(room->moved);
  free(room->settled);
  free(room->still);
  free(room->events);
  free(room);
}

API void room_gravity(Room* room, float x, float y, float z) {
  b3World_SetGravity(room->world, (b3Vec3){x, y, z});
}

// A slab whose top is at y = 0.
API void room_floor(Room* room, int on, float halfSize, float halfThickness, float friction) {
  if (!on) {
    if (b3Body_IsValid(room->floor)) b3DestroyBody(room->floor);
    room->floor = b3_nullBodyId;
    return;
  }
  if (b3Body_IsValid(room->floor)) return;
  b3BodyDef def = b3DefaultBodyDef();
  def.position.y = -halfThickness;
  room->floor = b3CreateBody(room->world, &def);
  b3ShapeDef shape = b3DefaultShapeDef();
  shape.baseMaterial.friction = friction;
  shape.baseMaterial.restitution = 0;
  b3BoxHull box = b3MakeBoxHull(halfSize, halfThickness, halfSize);
  b3CreateHullShape(room->floor, &shape, &box.base);
}

API int room_awake(Room* room) { return b3World_GetAwakeBodyCount(room->world); }
API float* room_state(Room* room) { return room->state; }
API uint8_t* room_flags(Room* room) { return room->flags; }
API int* room_events(Room* room) { return room->events; }
API int room_event_count(Room* room) { return room->eventCount; }

API void room_step(Room* room, float seconds, int substeps) {
  for (int i = 0; i < room->movedCount; i++) room->flags[room->moved[i]] = 0;
  room->movedCount = 0;
  room->eventCount = 0;
  b3World_Step(room->world, seconds, substeps);

  b3BodyEvents bodies = b3World_GetBodyEvents(room->world);
  for (int i = 0; i < bodies.moveCount; i++) {
    const b3BodyMoveEvent* event = bodies.moveEvents + i;
    int slot = (int)(intptr_t)event->userData - 1;
    if (slot < 0) continue;
    float* out = room->state + slot * STATE_FLOATS;
    b3Vec3 linear = b3Body_GetLinearVelocity(event->bodyId);
    b3Vec3 angular = b3Body_GetAngularVelocity(event->bodyId);
    b3Quat q = event->transform.q;
    out[0] = event->transform.p.x;
    out[1] = event->transform.p.y;
    out[2] = event->transform.p.z;
    out[3] = q.v.x;
    out[4] = q.v.y;
    out[5] = q.v.z;
    out[6] = q.s;
    memcpy(out + 7, &linear, sizeof linear);
    memcpy(out + 10, &angular, sizeof angular);
    room->flags[slot] = MOVED | (event->fellAsleep ? FELL_ASLEEP : 0);
    room->moved[room->movedCount++] = slot;
  }

  // Ends first: a pair that parts and meets again within one step stays one touch.
  b3ContactEvents contacts = b3World_GetContactEvents(room->world);
  b3SensorEvents sensors = b3World_GetSensorEvents(room->world);
  for (int i = 0; i < contacts.endCount; i++) {
    note(room, CONTACT_END, contacts.endEvents[i].shapeIdA, contacts.endEvents[i].shapeIdB);
  }
  for (int i = 0; i < sensors.endCount; i++) {
    note(room, SENSOR_END, sensors.endEvents[i].sensorShapeId, sensors.endEvents[i].visitorShapeId);
  }
  for (int i = 0; i < contacts.beginCount; i++) {
    note(room, CONTACT_BEGIN, contacts.beginEvents[i].shapeIdA, contacts.beginEvents[i].shapeIdB);
  }
  for (int i = 0; i < sensors.beginCount; i++) {
    note(room, SENSOR_BEGIN, sensors.beginEvents[i].sensorShapeId, sensors.beginEvents[i].visitorShapeId);
  }
  if (room->settling) settleRoom(room, seconds);
}

// --- bodies ---

// `type`: 0 fixed, 1 kinematic, 2 dynamic, as in Box3D.
API void body_create(Room* room, int slot, int type, float x, float y, float z, float qx, float qy, float qz, float qw) {
  grow(room, slot + 1);
  b3BodyDef def = b3DefaultBodyDef();
  def.type = (b3BodyType)type;
  def.position = (b3Pos){x, y, z};
  def.rotation = (b3Quat){{qx, qy, qz}, qw};
  def.userData = (void*)(intptr_t)(slot + 1);
  room->bodies[slot] = b3CreateBody(room->world, &def);
  room->flags[slot] = 0;
  room->settled[slot] = 0;
  room->still[slot] = 0;
}

API void body_destroy(Room* room, int slot) {
  if (room->settling) stir(room, slot);
  b3DestroyBody(room->bodies[slot]);
  room->bodies[slot] = b3_nullBodyId;
}

API void body_type(Room* room, int slot, int type) {
  release(room, slot);
  b3Body_SetType(room->bodies[slot], (b3BodyType)type);
}
API void body_bullet(Room* room, int slot, int on) { b3Body_SetBullet(room->bodies[slot], on != 0); }
// In a settling room, a body that is put there asleep settles at once.
API void body_wake(Room* room, int slot, int on) {
  if (on) release(room, slot);
  else if (room->settling && b3Body_GetType(room->bodies[slot]) == b3_dynamicBody) settle(room, slot);
  b3Body_SetAwake(room->bodies[slot], on != 0);
}
API int body_is_awake(Room* room, int slot) { return !room->settled[slot] && b3Body_IsAwake(room->bodies[slot]); }

API void body_place(Room* room, int slot, float x, float y, float z, float qx, float qy, float qz, float qw) {
  b3Pos from = b3Body_GetPosition(room->bodies[slot]);
  // What lay on it or against it has to fall.
  if (room->settling && (from.x != x || from.y != y || from.z != z)) stir(room, slot);
  release(room, slot);
  b3Body_SetTransform(room->bodies[slot], (b3Pos){x, y, z}, (b3Quat){{qx, qy, qz}, qw});
}

API void body_velocity(Room* room, int slot, float x, float y, float z, float ax, float ay, float az) {
  release(room, slot);
  b3Body_SetLinearVelocity(room->bodies[slot], (b3Vec3){x, y, z});
  b3Body_SetAngularVelocity(room->bodies[slot], (b3Vec3){ax, ay, az});
}

API void body_impulse(Room* room, int slot, float x, float y, float z) {
  release(room, slot);
  b3Body_ApplyLinearImpulseToCenter(room->bodies[slot], (b3Vec3){x, y, z}, true);
}

// Gives a kinematic body the velocity that has it there after `seconds`.
API void body_target(Room* room, int slot, float x, float y, float z, float qx, float qy, float qz, float qw, float seconds) {
  b3WorldTransform target = {{x, y, z}, {{qx, qy, qz}, qw}};
  b3Body_SetTargetTransform(room->bodies[slot], target, seconds, true);
}

// Writes what the body does now to its place in `state`.
API void body_read(Room* room, int slot) {
  b3BodyId body = room->bodies[slot];
  float* out = room->state + slot * STATE_FLOATS;
  b3Pos p = b3Body_GetPosition(body);
  b3Quat q = b3Body_GetRotation(body);
  b3Vec3 linear = b3Body_GetLinearVelocity(body);
  b3Vec3 angular = b3Body_GetAngularVelocity(body);
  out[0] = p.x;
  out[1] = p.y;
  out[2] = p.z;
  out[3] = q.v.x;
  out[4] = q.v.y;
  out[5] = q.v.z;
  out[6] = q.s;
  memcpy(out + 7, &linear, sizeof linear);
  memcpy(out + 10, &angular, sizeof angular);
}

// Everything about a body's matter. The mass is the one asked for, whatever its shapes would weigh.
API void body_matter(Room* room, int slot, float mass, float friction, float restitution, float linearDamping, float angularDamping, float gravityScale) {
  release(room, slot);
  b3BodyId body = room->bodies[slot];
  b3ShapeId shapes[MAX_BODY_SHAPES];
  int count = b3Body_GetShapes(body, shapes, MAX_BODY_SHAPES);
  float now = 0;
  for (int i = 0; i < count; i++) {
    b3Shape_SetFriction(shapes[i], friction);
    b3Shape_SetRestitution(shapes[i], restitution);
    now += b3Shape_ComputeMassData(shapes[i]).mass;
  }
  for (int i = 0; now > 0 && i < count; i++) {
    b3Shape_SetDensity(shapes[i], b3Shape_GetDensity(shapes[i]) * mass / now, i == count - 1);
  }
  b3Body_SetLinearDamping(body, linearDamping);
  b3Body_SetAngularDamping(body, angularDamping);
  b3Body_SetGravityScale(body, gravityScale);
}

API void body_rolling(Room* room, int slot, float resistance) {
  b3ShapeId shapes[MAX_BODY_SHAPES];
  int count = b3Body_GetShapes(room->bodies[slot], shapes, MAX_BODY_SHAPES);
  for (int i = 0; i < count; i++) {
    b3SurfaceMaterial material = b3Shape_GetSurfaceMaterial(shapes[i]);
    material.rollingResistance = resistance;
    b3Shape_SetSurfaceMaterial(shapes[i], material);
  }
}

// --- shapes ---

static b3ShapeDef shapeDef(int slot, int sensor) {
  b3ShapeDef def = b3DefaultShapeDef();
  def.userData = (void*)(intptr_t)(slot + 1);
  def.isSensor = sensor != 0;
  def.enableSensorEvents = true;
  def.enableContactEvents = true;
  return def;
}

API void shape_box(Room* room, int slot, int sensor, float hx, float hy, float hz) {
  b3ShapeDef def = shapeDef(slot, sensor);
  b3BoxHull box = b3MakeBoxHull(hx, hy, hz);
  b3CreateHullShape(room->bodies[slot], &def, &box.base);
}

API void shape_sphere(Room* room, int slot, int sensor, float radius) {
  b3ShapeDef def = shapeDef(slot, sensor);
  b3Sphere sphere = {b3Vec3_zero, radius};
  b3CreateSphereShape(room->bodies[slot], &def, &sphere);
}

API void shape_capsule(Room* room, int slot, int sensor, float x1, float y1, float z1, float x2, float y2, float z2, float radius) {
  b3ShapeDef def = shapeDef(slot, sensor);
  b3Capsule capsule = {{x1, y1, z1}, {x2, y2, z2}, radius};
  b3CreateCapsuleShape(room->bodies[slot], &def, &capsule);
}

// The hull around `count` points, 3 floats each. 0 if they are too flat for one.
API int shape_hull(Room* room, int slot, int sensor, const float* points, int count) {
  b3HullData* hull = b3CreateHull((const b3Vec3*)points, count, count);
  if (!hull) return 0;
  b3ShapeDef def = shapeDef(slot, sensor);
  b3CreateHullShape(room->bodies[slot], &def, hull);
  b3DestroyHull(hull);
  return 1;
}
