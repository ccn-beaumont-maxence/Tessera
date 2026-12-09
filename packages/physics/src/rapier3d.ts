import * as R from '@dimforge/rapier3d-compat';
import { type Entity, quat, Transform3D, type Vec3, vec3, type World } from '@tessera/core';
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
export const init3d = () => {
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
  return R.ColliderDesc.cuboid(d.hx, d.hy, d.hz);
};

const pose = (w: World, e: Entity) =>
  w.get(e, Transform3D) ?? missingTransform(e, w, 'Transform3D');
const axis = vec3();
const spin = quat();
const still = vec3();
/** Scratch vectors (Rapier copies them). */
const target = vec3();
const normal = vec3();

export class Physics3D extends Backend<R.RigidBody, R.Collider> {
  private readonly rw: R.World;
  private readonly queue = new R.EventQueue(true);

  constructor(gravity: Vec3) {
    super();
    this.rw = new R.World(gravity);
  }

  protected createBody(w: World, e: Entity, type: keyof typeof BODY): R.RigidBody {
    const t = pose(w, e);
    const rb = w.get(e, RigidBody);
    const desc = BODY[type]().setTranslation(t.position.x, t.position.y, t.position.z);
    desc.setRotation(t.rotation);
    if (rb) {
      desc.setLinvel(rb.velocity.x, rb.velocity.y, rb.velocity.z);
      desc.setGravityScale(rb.gravityScale).setLinearDamping(rb.linearDamping);
      if (rb.lockRotation) desc.lockRotations();
      else desc.setAngvel(rb.angularVelocity);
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
    const desc = R.ColliderDesc.cuboid(hw, hh, 0.5)
      .setCollisionGroups(groups)
      .setTranslation(x, y, 0)
      .setFriction(friction)
      .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    return this.rw.createCollider(desc, body);
  }

  protected createMesh(
    body: R.RigidBody,
    positions: Float32Array,
    indices: Uint32Array,
    friction: number,
  ) {
    const desc = R.ColliderDesc.trimesh(positions, indices)
      .setFriction(friction)
      .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    return this.rw.createCollider(desc, body);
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
    const q = t.rotation;
    const l = rec.last;
    const rb = w.get(e, RigidBody);
    if (rb && rec.type === 'kinematic') {
      // Move (not teleport) to Transform + velocity * dt: Rapier derives the speed that carries riders.
      const v = rb.velocity;
      const av = rb.angularVelocity;
      target.x = p.x + v.x * w.dt;
      target.y = p.y + v.y * w.dt;
      target.z = p.z + v.z * w.dt;
      rec.body.setNextKinematicTranslation(target);
      quat.fromAxisAngle(vec3.normalize(av, axis), vec3.len(av) * w.dt, spin);
      rec.body.setNextKinematicRotation(quat.multiply(spin, q, spin));
    } else {
      if (p.x !== l.x || p.y !== l.y || p.z !== l.z) rec.body.setTranslation(p, true);
      if (q.x !== l.a || q.y !== l.b || q.z !== l.c || q.w !== l.d) rec.body.setRotation(q, true);
    }
    if (!rb) return;
    const v = rb.velocity;
    const av = rb.angularVelocity;
    if (rec.type !== 'kinematic' && (v.x !== rec.v.x || v.y !== rec.v.y || v.z !== rec.v.z)) {
      rec.body.setLinvel(v, true);
    }
    const relock = rb.lockRotation !== rec.lock;
    if (relock) {
      rec.lock = rb.lockRotation;
      rec.body.lockRotations(rec.lock, true);
    }
    // A locked body does not spin, whatever angularVelocity says (same as locked at creation).
    const spun = av.x !== rec.av.x || av.y !== rec.av.y || av.z !== rec.av.z;
    if (rec.type !== 'kinematic' && (relock || spun)) {
      rec.body.setAngvel(rec.lock ? still : av, true);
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
    const q = rec.body.rotation();
    t.position.x = rec.last.x = p.x;
    t.position.y = rec.last.y = p.y;
    t.position.z = rec.last.z = p.z;
    t.rotation.x = rec.last.a = q.x;
    t.rotation.y = rec.last.b = q.y;
    t.rotation.z = rec.last.c = q.z;
    t.rotation.w = rec.last.d = q.w;
    const rb = w.get(e, RigidBody);
    // Kinematic velocities are game input: reading back the derived ones would compound them.
    if (!rb || rec.type === 'kinematic') return;
    const v = rec.body.linvel();
    rb.velocity.x = rec.v.x = v.x;
    rb.velocity.y = rec.v.y = v.y;
    rb.velocity.z = rec.v.z = v.z;
    const av = rec.body.angvel();
    rb.angularVelocity.x = rec.av.x = av.x;
    rb.angularVelocity.y = rec.av.y = av.y;
    rb.angularVelocity.z = rec.av.z = av.z;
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
      out.z = n.z * s + 0;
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
    const len = Math.hypot(dir.x, dir.y, dir.z ?? 0) || 1;
    const d = { x: dir.x / len, y: dir.y / len, z: (dir.z ?? 0) / len };
    const o = { x: origin.x, y: origin.y, z: origin.z ?? 0 };
    const exclude = opts.exclude === undefined ? undefined : this.recs.get(opts.exclude)?.body;
    const flags = opts.sensors ? undefined : R.QueryFilterFlags.EXCLUDE_SENSORS;
    const groups = this.queryGroups(opts.mask);
    const hit = this.rw.castRayAndGetNormal(
      new R.Ray(o, d),
      max,
      true,
      flags,
      groups,
      undefined,
      exclude,
    );
    if (!hit) return null;
    const s = hit.timeOfImpact;
    return {
      entity: this.entityOf(hit.collider),
      point: { x: o.x + d.x * s, y: o.y + d.y * s, z: o.z + d.z * s },
      normal: { x: hit.normal.x, y: hit.normal.y, z: hit.normal.z },
      distance: s,
    };
  }

  overlap(shape: Shape, size: Point, position: Point, mask: string): Entity[] {
    const out: Entity[] = [];
    const pos = { x: position.x, y: position.y, z: position.z ?? 0 };
    this.rw.intersectionsWithShape(
      pos,
      { x: 0, y: 0, z: 0, w: 1 },
      shapeDesc(shape, size).shape,
      (c) => {
        out.push(this.entityOf(c));
        return true;
      },
      undefined,
      this.queryGroups(mask, 'overlap'),
    );
    return out;
  }
}
