import { type Entity, resource, type Vec3, vec3, type World } from '@tessera/core';
import type { Point, RayHit, RayOptions } from './backend';
import { Collision, type Shape } from './components';

export type { Point, RayHit, RayHit2D, RayOptions } from './backend';
export * from './components';

const PhysicsState = resource('Physics', () => ({ backend: null as AnyBackend | null }), {
  internal: true,
});

type Rapier2D = typeof import('./rapier2d');
type Rapier3D = typeof import('./rapier3d');
type AnyBackend = InstanceType<Rapier2D['Physics2D']> | InstanceType<Rapier3D['Physics3D']>;
let rapier2d: Rapier2D | null = null;
let rapier3d: Rapier3D | null = null;

/** Downloads and initializes the Rapier build for `dimension` (once). */
export async function loadPhysics(dimension: '2d' | '3d'): Promise<void> {
  // Dynamic imports: a game only downloads the Rapier build for its dimension.
  if (dimension === '2d') {
    const m = await import('./rapier2d');
    await m.init2d();
    rapier2d = m;
  } else {
    const m = await import('./rapier3d');
    await m.init3d();
    rapier3d = m;
  }
}

/**
 * Schedules the `Physics` system at this point of the system order (Rapier must be loaded, see
 * `loadPhysics`). Bodies sync from RigidBody/Collider + Transform2D/Transform3D every step.
 */
export function startPhysics(
  world: World,
  options: { dimension: '2d' | '3d'; gravity?: Vec3 },
): void {
  const gravity = options.gravity ?? vec3(0, -9.81, 0);
  const m = options.dimension === '2d' ? rapier2d : rapier3d;
  if (!m) throw new Error(`physics: await loadPhysics('${options.dimension}') first`);
  const backend: AnyBackend =
    'Physics2D' in m ? new m.Physics2D(gravity) : new m.Physics3D(gravity);
  const state = world.resource(PhysicsState);
  state.backend?.dispose();
  state.backend = backend;
  backend.world = world;
  world.addSystem({ name: 'Physics', reads: [], writes: [], run: (w) => backend.step(w) });
}

/** `loadPhysics` then `startPhysics`. */
export async function addPhysics(
  world: World,
  options: { dimension: '2d' | '3d'; gravity?: Vec3 },
): Promise<void> {
  await loadPhysics(options.dimension);
  startPhysics(world, options);
}

function backendOf(world: World): AnyBackend {
  const b = world.resource(PhysicsState).backend;
  if (!b) throw new Error('physics: call `await addPhysics(world, { dimension })` in setup first');
  return b;
}

/** First solid hit along `direction` (normalized for you), or null. Sensors ignored by default. */
export function raycast(
  world: World,
  origin: Point,
  direction: Point,
  maxDistance = 1000,
  options: RayOptions = {},
): RayHit | null {
  return backendOf(world).raycast(origin, direction, maxDistance, options);
}

/**
 * Entities whose colliders (sensors included) intersect `shape` (Collider size semantics)
 * placed at `position`; `mask` keeps only those layers (space-separated, see Collider.mask).
 */
export function overlap(
  world: World,
  shape: Shape,
  size: Point,
  position: Point,
  options: { mask?: string } = {},
): Entity[] {
  return backendOf(world).overlap(shape, size, position, options.mask ?? '');
}

/** One Collision as seen by one of its two entities. */
export interface Contact {
  other: Entity;
  started: boolean;
  sensor: boolean;
  /** The other's surface normal at the contact, pointing toward this entity (zero if none). */
  normal: Vec3;
}

const NONE: readonly Contact[] = Object.freeze([]);
const Contacts = resource(
  'Contacts',
  () => ({
    frame: -1,
    by: new Map<Entity, Contact[]>(),
    free: [] as Contact[][],
    /** Contact objects reused every frame; `used` of them hold this frame's contacts. */
    pool: [] as Contact[],
    used: 0,
  }),
  { internal: true },
);

/**
 * The previous frame's Collision events involving `e`, from its side: `other` is the other
 * entity. Indexed once per frame, so per-entity systems need not scan every event. The
 * Contact objects are reused the next frame: copy the fields to keep them.
 */
export function contacts(world: World, e: Entity): readonly Contact[] {
  const c = world.resource(Contacts);
  if (c.frame !== world.frame) {
    c.frame = world.frame;
    c.used = 0;
    for (const list of c.by.values()) {
      list.length = 0;
      c.free.push(list);
    }
    c.by.clear();
    for (const h of world.events(Collision)) {
      const n = h.normal;
      add(c, h.a, h.b, h, n.x + 0, n.y + 0, n.z + 0);
      add(c, h.b, h.a, h, -n.x + 0, -n.y + 0, -n.z + 0);
    }
  }
  return c.by.get(e) ?? NONE;
}

function add(
  c: ReturnType<typeof Contacts.create>,
  e: Entity,
  other: Entity,
  h: { started: boolean; sensor: boolean },
  x: number,
  y: number,
  z: number,
): void {
  let list = c.by.get(e);
  if (!list) {
    list = c.free.pop() ?? [];
    c.by.set(e, list);
  }
  let k = c.pool[c.used++];
  if (!k) {
    k = { other, started: false, sensor: false, normal: vec3() };
    c.pool.push(k);
  }
  k.other = other;
  k.started = h.started;
  k.sensor = h.sensor;
  k.normal.x = x;
  k.normal.y = y;
  k.normal.z = z;
  list.push(k);
}
