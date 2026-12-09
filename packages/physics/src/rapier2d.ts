import * as R from '@dimforge/rapier2d-compat';
import { type Entity, Transform2D, type Vec3, type World } from '@tessera/core';
import {
  Backend,
  type ColliderData,
  dims,
  missingTransform,
  type Point,
  type RayHit,
  type RayOptions,
  type Rec,
} from './backend';
import { RigidBody, type Shape } from './components';

let ready: Promise<void> | null = null;
export const init2d = () => {
  ready ??= R.init();
  return ready;
};

const BODY = {
  dynamic: () => R.RigidBodyDesc.dynamic(),
  fixed: () => R.RigidBodyDesc.fixed(),
  kinematic: () => R.RigidBodyDesc.kinematicPositionBased(),
};

const shapeDesc = (shape: Shape, size: Point) => {
  const d = dims(shape, size);
  if (shape === 'sphere') return R.ColliderDesc.ball(d.r);
  if (shape === 'capsule') return R.ColliderDesc.capsule(d.hh, d.r);
  return R.ColliderDesc.cuboid(d.hx, d.hy);
};

const pose = (w: World, e: Entity) =>
  w.get(e, Transform2D) ?? missingTransform(e, w, 'Transform2D');
/** Scratch vectors (Rapier copies them). */
const target = { x: 0, y: 0 };
const normal = { x: 0, y: 0 };

export class Physics2D extends Backend<R.RigidBody, R.Collider> {
  private readonly rw: R.World;
  private readonly queue = new R.EventQueue(true);

  constructor(gravity: Vec3) {
    super();
    this.rw = new R.World({ x: gravity.x, y: gravity.y });
  }

  protected createBody(w: World, e: Entity, type: keyof typeof BODY): R.RigidBody {
    const t = pose(w, e);
    const rb = w.get(e, RigidBody);
    const desc = BODY[type]().setTranslation(t.position.x, t.position.y).setRotation(t.rotation);
    if (rb) {
      desc.setLinvel(rb.velocity.x, rb.velocity.y);
      desc.setGravityScale(rb.gravityScale).setLinearDamping(rb.linearDamping);
      if (rb.lockRotation) desc.lockRotations();
      else desc.setAngvel(rb.angularVelocity.z);
    }
    return this.rw.createRigidBody(desc);
  }

  protected createCollider(c: ColliderData, groups: number, body: R.RigidBody): R.Collider {
    const desc = shapeDesc(c.shape, c.size)
      .setCollisionGroups(groups)
      .setSensor(c.sensor)
      .setFriction(c.friction)
      .setRestitution(c.restitution)
      .setDensity(c.density)
      .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    return this.rw.createCollider(desc, body);
  }

  protected createBox(
    body: R.RigidBody,
    x: number,
    y: number,
    hw: number,
    hh: number,
    friction: number,
    groups: number,
  ) {
    const desc = R.ColliderDesc.cuboid(hw, hh)
      .setCollisionGroups(groups)
      .setTranslation(x, y)
      .setFriction(friction)
      .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    return this.rw.createCollider(desc, body);
  }

  protected createMesh(): R.Collider {
    throw new Error('Terrain is 3D only: use a Tilemap for 2D ground');
  }

  protected updateCollider(col: R.Collider, c: ColliderData, groups: number): void {
    col.setCollisionGroups(groups);
    col.setSensor(c.sensor);
    col.setFriction(c.friction);
    col.setRestitution(c.restitution);
    col.setDensity(c.density);
  }

  protected removeBody(body: R.RigidBody): void {
    this.rw.removeRigidBody(body);
  }

  protected removeCollider(c: R.Collider): void {
    this.rw.removeCollider(c, true);
  }

  protected push(w: World, e: Entity, rec: Rec<R.RigidBody, R.Collider>): void {
    const t = pose(w, e);
    const p = t.position;
    const l = rec.last;
    const rb = w.get(e, RigidBody);
    if (rb && rec.type === 'kinematic') {
      // Move (not teleport) to Transform + velocity * dt: Rapier derives the speed that carries riders.
      const v = rb.velocity;
      target.x = p.x + v.x * w.dt;
      target.y = p.y + v.y * w.dt;
      rec.body.setNextKinematicTranslation(target);
      rec.body.setNextKinematicRotation(t.rotation + rb.angularVelocity.z * w.dt);
    } else {
      if (p.x !== l.x || p.y !== l.y) rec.body.setTranslation(p, true);
      if (t.rotation !== l.a) rec.body.setRotation(t.rotation, true);
    }
    if (!rb) return;
    const v = rb.velocity;
    if (rec.type !== 'kinematic' && (v.x !== rec.v.x || v.y !== rec.v.y)) {
      rec.body.setLinvel(v, true);
    }
    const relock = rb.lockRotation !== rec.lock;
    if (relock) {
      rec.lock = rb.lockRotation;
      rec.body.lockRotations(rec.lock, true);
    }
    // A locked body does not spin, whatever angularVelocity says (same as locked at creation).
    if (rec.type !== 'kinematic' && (relock || rb.angularVelocity.z !== rec.av.z)) {
      rec.body.setAngvel(rec.lock ? 0 : rb.angularVelocity.z, true);
    }
    if (rb.gravityScale !== rec.gs) {
      rec.gs = rb.gravityScale;
      rec.body.setGravityScale(rec.gs, true);
    }
    if (rb.linearDamping !== rec.ld) {
      rec.ld = rb.linearDamping;
      rec.body.setLinearDamping(rec.ld);
    }
  }

  protected simulate(w: World, onEvent: (h1: number, h2: number, started: boolean) => void) {
    this.rw.timestep = w.dt;
    this.rw.step(this.queue);
    this.queue.drainCollisionEvents(onEvent);
  }

  protected pull(w: World, e: Entity, rec: Rec<R.RigidBody, R.Collider>): void {
    const t = pose(w, e);
    const p = rec.body.translation();
    t.position.x = rec.last.x = p.x;
    t.position.y = rec.last.y = p.y;
    t.rotation = rec.last.a = rec.body.rotation();
    const rb = w.get(e, RigidBody);
    // Kinematic velocities are game input: reading back the derived ones would compound them.
    if (!rb || rec.type === 'kinematic') return;
    const v = rec.body.linvel();
    rb.velocity.x = rec.v.x = v.x;
    rb.velocity.y = rec.v.y = v.y;
    rb.angularVelocity.z = rec.av.z = rec.body.angvel();
  }

  protected isSensor(handle: number): boolean {
    return this.rw.getCollider(handle)?.isSensor() ?? false;
  }

  protected contactNormal(h1: number, h2: number, out: Vec3): void {
    const c1 = this.rw.getCollider(h1);
    const c2 = this.rw.getCollider(h2);
    if (!c1 || !c2) return;
    this.rw.contactPair(c1, c2, (m, flipped) => {
      if (out.x !== 0 || out.y !== 0 || out.z !== 0 || m.numContacts() === 0) return;
      const n = m.normal(normal);
      const s = flipped ? -1 : 1;
      out.x = n.x * s + 0;
      out.y = n.y * s + 0;
      out.z = 0;
    });
  }

  protected scaleOf(w: World, e: Entity): Point {
    return pose(w, e).scale;
  }

  dispose(): void {
    this.queue.free();
    this.rw.free();
  }

  raycast(origin: Point, dir: Point, max: number, opts: RayOptions): RayHit | null {
    const len = Math.hypot(dir.x, dir.y) || 1;
    const d = { x: dir.x / len, y: dir.y / len };
    const exclude = opts.exclude === undefined ? undefined : this.recs.get(opts.exclude)?.body;
    const flags = opts.sensors ? undefined : R.QueryFilterFlags.EXCLUDE_SENSORS;
    const groups = this.queryGroups(opts.mask);
    const ray = new R.Ray({ x: origin.x, y: origin.y }, d);
    const hit = this.rw.castRayAndGetNormal(ray, max, true, flags, groups, undefined, exclude);
    if (!hit) return null;
    const s = hit.timeOfImpact;
    return {
      entity: this.entityOf(hit.collider),
      point: { x: origin.x + d.x * s, y: origin.y + d.y * s, z: 0 },
      normal: { x: hit.normal.x, y: hit.normal.y, z: 0 },
      distance: s,
    };
  }

  overlap(shape: Shape, size: Point, position: Point, mask: string): Entity[] {
    const out: Entity[] = [];
    const groups = this.queryGroups(mask, 'overlap');
    this.rw.intersectionsWithShape(
      position,
      0,
      shapeDesc(shape, size).shape,
      (c) => {
        out.push(this.entityOf(c));
        return true;
      },
      undefined,
      groups,
    );
    return out;
  }
}
