import {
  type DeepReadonly,
  type Entity,
  Parent,
  Terrain,
  Tilemap,
  Transform3D,
  terrainMesh,
  tileRects,
  type Vec2,
  type Vec3,
  vec3,
  type World,
} from '@tessera/core';
import { Collider, Collision, RigidBody, type Shape } from './components';

export interface RayHit {
  entity: Entity;
  point: Vec3;
  normal: Vec3;
  distance: number;
}

/** RayHit as seen by 2D code (z is 0). */
export interface RayHit2D {
  entity: Entity;
  point: Vec2;
  normal: Vec2;
  distance: number;
}

/** Accepts Vec2 or Vec3; z defaults to 0 and is ignored in 2D. */
export interface Point {
  x: number;
  y: number;
  z?: number;
}

export interface RayOptions {
  /** Ignore this entity's body (e.g. the caster itself). */
  exclude?: Entity;
  /** Hit sensors too (default false). */
  sensors?: boolean;
  /** Only hit colliders on these layers, space-separated (default all, see Collider.mask). */
  mask?: string;
}

interface Handle {
  handle: number;
}
export interface Rec<B, C> {
  body: B;
  collider: C | null;
  type: string;
  /** Last pose/velocity written to or read from Rapier, to detect game-side changes. */
  last: { x: number; y: number; z: number; a: number; b: number; c: number; d: number };
  v: { x: number; y: number; z: number };
  av: { x: number; y: number; z: number };
  lock: boolean;
  /** gravityScale and linearDamping last written to Rapier. */
  gs: number;
  ld: number;
  /** Collider fields (size scaled) last written to Rapier; a change updates the collider. */
  col: ColliderData | null;
}

type Hit = { a: Entity; b: Entity; started: boolean; sensor: boolean; normal: Vec3 };
type TileBody<B, C> = {
  body: B;
  colliders: C[];
  tiles: readonly string[];
  size: number;
  friction: number;
};
const BODIES = [RigidBody] as const;
const COLLIDERS = [Collider] as const;
const MAPS = [Tilemap] as const;
const TERRAINS = [Transform3D, Terrain] as const;

/** Entity bookkeeping and event plumbing shared by the 2D and 3D Rapier adapters. */
export abstract class Backend<B extends Handle, C extends Handle> {
  protected readonly recs = new Map<Entity, Rec<B, C>>();
  protected readonly owners = new Map<number, Entity>();
  /** Removed collider handles (-> was sensor), kept owned until Rapier reports their 'ended' events. */
  private readonly gone = new Map<number, boolean>();
  /** A collider was rebuilt this step: its events are held in `held` until they can be netted. */
  private rebuilt = false;
  private readonly held: (Hit | null)[] = [];
  /** Static body per Tilemap, rebuilt when its tiles, size or friction change. */
  private readonly maps = new Map<Entity, TileBody<B, C>>();
  /** Static triangle mesh per Terrain (3D), built once. */
  private readonly grounds = new Map<Entity, { body: B; collider: C }>();
  /** World being stepped, read by the hoisted callbacks below so a step allocates none. */
  private w: World | null = null;
  /** Layer names; a layer's group bit is 1 << its index. */
  private readonly layers = ['default'];
  private readonly masks = new Map<string, number>();
  /** The world this backend steps (set by startPhysics), scanned for layers on an unknown mask name. */
  world!: World;
  /**
   * Collision payloads, one pool per step parity: a step's events are read during the next frame
   * and dropped after it, so the pool is reused two steps later (see Collision).
   */
  private readonly hits: [Hit[], Hit[]] = [[], []];
  private hitPool: Hit[] = this.hits[0];
  private hitCount = 0;
  /** Collider size times the Transform scale (scratch). */
  private readonly scaledSize = vec3();

  abstract raycast(origin: Point, dir: Point, max: number, opts: RayOptions): RayHit | null;
  abstract overlap(shape: Shape, size: Point, position: Point, mask: string): Entity[];
  /** Frees the Rapier world (WASM memory). */
  abstract dispose(): void;
  protected abstract createBody(w: World, e: Entity, type: string): B;
  /** `c.size` is already scaled; `groups` packs layer and mask (see `groups`). */
  protected abstract createCollider(c: ColliderData, groups: number, body: B): C;
  protected abstract updateCollider(col: C, c: ColliderData, groups: number): void;
  protected abstract removeBody(body: B): void;
  protected abstract removeCollider(c: C): void;
  /** Fixed box collider centered at (x, y) in the body's frame. */
  protected abstract createBox(
    body: B,
    x: number,
    y: number,
    hw: number,
    hh: number,
    friction: number,
    groups: number,
  ): C;
  /** Fixed triangle mesh in the body's frame (3D only). */
  protected abstract createMesh(
    body: B,
    positions: Float32Array,
    indices: Uint32Array,
    friction: number,
    groups: number,
  ): C;
  protected abstract push(w: World, e: Entity, rec: Rec<B, C>): void;
  protected abstract simulate(
    w: World,
    onEvent: (h1: number, h2: number, started: boolean) => void,
  ): void;
  protected abstract pull(w: World, e: Entity, rec: Rec<B, C>): void;
  protected abstract isSensor(handle: number): boolean;
  /** Writes the contact normal pointing from collider h1 toward h2 into `out` (zero if none). */
  protected abstract contactNormal(h1: number, h2: number, out: Vec3): void;
  protected abstract scaleOf(w: World, e: Entity): Point;

  step(w: World): void {
    this.w = w;
    this.hitPool = this.hitPool === this.hits[0] ? this.hits[1] : this.hits[0];
    this.hitCount = 0;
    this.sync(w);
    this.recs.forEach(this.pushRec);
    this.simulate(w, this.onEvent);
    if (this.rebuilt) this.net(w);
    this.gone.forEach(this.disown);
    this.gone.clear();
    this.recs.forEach(this.pullRec);
    this.w = null;
  }

  private readonly pushRec = (rec: Rec<B, C>, e: Entity) => this.push(this.w as World, e, rec);
  private readonly pullRec = (rec: Rec<B, C>, e: Entity) => this.pull(this.w as World, e, rec);
  private readonly disown = (_: boolean, h: number) => this.owners.delete(h);
  private readonly ensureE = (e: Entity) => this.ensure(this.w as World, e);

  private readonly onEvent = (h1: number, h2: number, started: boolean): void => {
    const a = this.owners.get(h1);
    const b = this.owners.get(h2);
    if (a === undefined || b === undefined) return;
    const sensor =
      (this.gone.get(h1) ?? this.isSensor(h1)) || (this.gone.get(h2) ?? this.isSensor(h2));
    let hit = this.hitPool[this.hitCount++];
    if (!hit) {
      hit = { a, b, started, sensor, normal: vec3() };
      this.hitPool.push(hit);
    }
    hit.a = a;
    hit.b = b;
    hit.started = started;
    hit.sensor = sensor;
    hit.normal.x = hit.normal.y = hit.normal.z = 0;
    if (started && !sensor) this.contactNormal(h2, h1, hit.normal);
    if (this.rebuilt) this.held.push(hit);
    else (this.w as World).emit(Collision, hit);
  };

  /**
   * Emits the held events, minus each ended/started pair on the same two entities: Rapier never
   * reports both for one pair of handles in a step, so such a pair is a rebuilt collider still touching.
   */
  private net(w: World): void {
    const h = this.held;
    // ponytail: O(n^2) over one step's events, only on steps that rebuilt a collider.
    for (let i = 0; i < h.length; i++) {
      const x = h[i];
      if (!x) continue;
      const j = h.findIndex(
        (y, k) =>
          k > i &&
          y !== null &&
          y.started !== x.started &&
          ((y.a === x.a && y.b === x.b) || (y.a === x.b && y.b === x.a)),
      );
      if (j >= 0) h[j] = null;
      else w.emit(Collision, x);
    }
    h.length = 0;
    this.rebuilt = false;
  }

  /** Rapier collision groups for `e`'s layer and mask (space-separated layer names, '' = all). */
  protected groups(layer: string, mask: string, e = -1): number {
    return ((this.bit(layer || 'default') << 16) | this.maskBits(mask, 'Collider', e)) >>> 0;
  }

  /** Query groups: colliders on any layer of `mask` ('' = all). */
  protected queryGroups(mask = '', source: 'raycast' | 'overlap' = 'raycast'): number {
    return ((0xffff << 16) | this.maskBits(mask, source, -1)) >>> 0;
  }

  /** A mask name must be the layer of some Collider in the world when the mask is used. */
  private maskBits(mask: string, source: string, e: Entity): number {
    let m = this.masks.get(mask);
    if (m === undefined) {
      const names = mask.split(/[\s,]+/).filter(Boolean);
      m = names.length === 0 ? 0xffff : 0;
      for (const n of names) {
        if (!this.layers.includes(n)) this.world.each(COLLIDERS, this.declare);
        const i = this.layers.indexOf(n);
        if (i < 0) {
          const who = e >= 0 ? `Collider on #${e} ${this.world.nameOf(e)}`.trim() : source;
          throw new Error(
            `${who}: mask "${n}" is no Collider's layer (known: ${this.layers.join(', ')}); fix the name, or give a Collider that layer before using the mask`,
          );
        }
        m |= 1 << i;
      }
      this.masks.set(mask, m);
    }
    return m;
  }

  private readonly declare = (_: Entity, c: DeepReadonly<ColliderData>): void => {
    this.bit(c.layer || 'default');
  };

  private bit(layer: string): number {
    let i = this.layers.indexOf(layer);
    if (i < 0) {
      if (this.layers.length === 16) {
        throw new Error(
          `Collider: layer "${layer}" is one too many (16 max: ${this.layers.join(', ')}); reuse a layer`,
        );
      }
      i = this.layers.push(layer) - 1;
    }
    return 1 << i;
  }

  /** Creates, updates and removes Rapier objects to match the components. */
  private sync(w: World): void {
    this.recs.forEach(this.syncRec);
    w.each(BODIES, this.ensureE);
    w.each(COLLIDERS, this.ensureE);
    this.maps.forEach(this.syncMap);
    w.each(MAPS, this.buildMap);
    this.grounds.forEach(this.syncGround);
    w.each(TERRAINS, this.buildGround);
  }

  private readonly syncRec = (rec: Rec<B, C>, e: Entity): void => {
    const w = this.w as World;
    const rb = w.get(e, RigidBody);
    const c = w.get(e, Collider);
    if (!w.alive(e) || (!rb && !c) || (rb?.type ?? 'fixed') !== rec.type) {
      this.drop(e, rec);
    } else if (rec.collider && !c) {
      this.forget(rec.collider.handle);
      this.removeCollider(rec.collider);
      rec.collider = null;
    } else if (rec.collider && c && rec.col) {
      const size = this.scaled(w, e, c);
      if (!sameShape(c, size, rec.col)) {
        // Rapier's setShape keeps a resting contact's old manifold (no push-out), so rebuild;
        // step() cancels the ended/started pairs the new handle causes.
        this.rebuilt = true;
        this.forget(rec.collider.handle);
        this.removeCollider(rec.collider);
        rec.collider = null;
      } else if (!sameFields(c, rec.col)) {
        rec.col = { ...c, size: { ...size } };
        this.updateCollider(rec.collider, rec.col, this.groups(c.layer, c.mask, e));
      }
    }
  };

  private readonly syncMap = (m: TileBody<B, C>, e: Entity): void => {
    const t = (this.w as World).get(e, Tilemap);
    if (t && t.tiles === m.tiles && t.size === m.size && t.friction === m.friction) return;
    for (const c of m.colliders) this.forget(c.handle);
    this.removeBody(m.body);
    this.maps.delete(e);
  };

  private readonly buildMap = (
    e: Entity,
    t: DeepReadonly<ReturnType<typeof Tilemap.create>>,
  ): void => {
    if (this.maps.has(e)) return;
    const body = this.createBody(this.w as World, e, 'fixed');
    const colliders = tileRects(t).map((r) => {
      const c = this.createBox(
        body,
        (r.col + r.w / 2) * t.size,
        -(r.row + r.h / 2) * t.size,
        (r.w * t.size) / 2,
        (r.h * t.size) / 2,
        t.friction,
        this.groups('default', ''),
      );
      this.owners.set(c.handle, e);
      return c;
    });
    this.maps.set(e, { body, colliders, tiles: t.tiles, size: t.size, friction: t.friction });
  };

  private readonly syncGround = (g: { body: B; collider: C }, e: Entity): void => {
    const w = this.w as World;
    if (w.alive(e) && w.get(e, Terrain)) return;
    this.forget(g.collider.handle);
    this.removeBody(g.body);
    this.grounds.delete(e);
  };

  private readonly buildGround = (
    e: Entity,
    p: DeepReadonly<ReturnType<typeof Transform3D.create>>,
    t: DeepReadonly<ReturnType<typeof Terrain.create>>,
  ): void => {
    if (this.grounds.has(e)) return;
    const body = this.createBody(this.w as World, e, 'fixed');
    const { positions, indices } = terrainMesh(t, p.position);
    const groups = this.groups('default', '');
    const collider = this.createMesh(body, positions, indices, t.friction, groups);
    this.owners.set(collider.handle, e);
    this.grounds.set(e, { body, collider });
  };

  private scaled(w: World, e: Entity, c: ColliderData): Vec3 {
    const s = this.scaleOf(w, e);
    const out = this.scaledSize;
    out.x = c.size.x * Math.abs(s.x);
    out.y = c.size.y * Math.abs(s.y);
    out.z = c.size.z * Math.abs(s.z ?? 1);
    return out;
  }

  private ensure(w: World, e: Entity): void {
    if (w.get(e, Parent)) {
      throw new Error(
        `physics: #${e} ${w.nameOf(e)} has a Parent; RigidBody/Collider must be on a root entity (move it to the parent or remove Parent)`,
      );
    }
    let rec = this.recs.get(e);
    if (!rec) {
      const rb = w.get(e, RigidBody);
      const type = rb?.type ?? 'fixed';
      if (type !== 'dynamic' && type !== 'fixed' && type !== 'kinematic') {
        throw new Error(
          `RigidBody on #${e}: unknown type "${type}" (use dynamic, fixed, kinematic)`,
        );
      }
      rec = {
        body: this.createBody(w, e, type),
        collider: null,
        type,
        last: { x: 0, y: 0, z: 0, a: 0, b: 0, c: 0, d: 0 },
        v: { x: 0, y: 0, z: 0 },
        av: { x: 0, y: 0, z: 0 },
        lock: rb?.lockRotation ?? false,
        gs: rb?.gravityScale ?? 1,
        ld: rb?.linearDamping ?? 0,
        col: null,
      };
      this.recs.set(e, rec);
      this.pull(w, e, rec);
    }
    const c = w.get(e, Collider);
    if (c && !rec.collider) {
      rec.col = { ...c, size: { ...this.scaled(w, e, c) } };
      rec.collider = this.createCollider(rec.col, this.groups(c.layer, c.mask, e), rec.body);
      this.owners.set(rec.collider.handle, e);
    }
  }

  private drop(e: Entity, rec: Rec<B, C>): void {
    if (rec.collider) this.forget(rec.collider.handle);
    this.removeBody(rec.body);
    this.recs.delete(e);
  }

  /** Call before removing a collider from Rapier: its owner stays known for the 'ended' events. */
  private forget(handle: number): void {
    this.gone.set(handle, this.isSensor(handle));
  }

  protected entityOf(c: Handle): Entity {
    return this.owners.get(c.handle) ?? -1;
  }
}

export type ColliderData = ReturnType<typeof Collider.create>;
export type RigidBodyData = ReturnType<typeof RigidBody.create>;

/** `size` is `a`'s scaled size; `b` was stored scaled. */
function sameShape(a: ColliderData, size: Vec3, b: ColliderData): boolean {
  return a.shape === b.shape && size.x === b.size.x && size.y === b.size.y && size.z === b.size.z;
}

function sameFields(a: ColliderData, b: ColliderData): boolean {
  return (
    a.layer === b.layer &&
    a.mask === b.mask &&
    a.sensor === b.sensor &&
    a.friction === b.friction &&
    a.restitution === b.restitution &&
    a.density === b.density
  );
}

export function missingTransform(e: Entity, w: World, name: string): never {
  throw new Error(
    `physics: entity #${e} ${w.nameOf(e)} has a RigidBody/Collider but no ${name}; add ${name}`,
  );
}

/** Shape constructor arguments from a Collider-style size. */
export function dims(shape: Shape, size: Point) {
  if (shape !== 'box' && shape !== 'sphere' && shape !== 'capsule') {
    throw new Error(`Collider: unknown shape "${String(shape)}" (use box, sphere, capsule)`);
  }
  const r = size.x / 2;
  return {
    r,
    hh: Math.max(size.y / 2 - r, 0),
    hx: size.x / 2,
    hy: size.y / 2,
    hz: (size.z ?? 1) / 2,
  };
}
