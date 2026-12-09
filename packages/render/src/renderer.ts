import { loaded, loadModel, loadTexture } from '@tessera/assets';
import {
  type Color,
  compose2D,
  compose3D,
  type DeepReadonly,
  type Entity,
  PARTICLE_STRIDE,
  Particles,
  type Pose2D,
  type Pose3D,
  parentOf,
  particlesOf,
  type Quat,
  quat,
  type Term,
  Terrain,
  type TerrainData,
  Tilemap,
  type TilemapData,
  TRACK_STRIDE,
  Transform2D,
  Transform3D,
  terrainFacet,
  terrainMesh,
  terrainTracks,
  trackLife,
  type Vec3,
  vec3,
  type World,
} from '@tessera/core';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { Animator, Camera2D, Camera3D, Light, Mesh, Sprite, Text } from './components';

interface Prev {
  p: Vec3;
  q: Quat;
  /** 2D rotation. */
  a: number;
}
interface Node<T extends THREE.Object3D> {
  obj: T;
  key: string;
  stamp: number;
}
interface SpriteNode extends Node<THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>> {
  /** Frame size in pixels once the image is loaded. */
  px: { w: number; h: number } | null;
}
/** glTF animation state, kept in the model group's userData. */
interface ModelData {
  mixer: THREE.AnimationMixer;
  clips: THREE.AnimationClip[];
  /** Clip currently bound (null = none yet). */
  clip: string | null;
  action: THREE.AnimationAction | null;
}

interface TilemapNode extends Node<THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>> {
  /** Inputs of the current geometry: rebuilt when one changes. */
  tiles: readonly string[];
  size: number;
  chars: string;
  columns: number;
  rows: number;
}

/** One quad per drawn tile, top-left corner at the origin, UVs picking spritesheet frames. */
function tileGeometry(t: DeepReadonly<TilemapData>): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const index: number[] = [];
  const s = t.size;
  for (const [r, row] of t.tiles.entries()) {
    for (let c = 0; c < row.length; c++) {
      const f = t.chars.indexOf(row[c] as string);
      if (f < 0) continue;
      const fc = f % t.columns;
      const fr = Math.floor(f / t.columns) % t.rows;
      const u0 = fc / t.columns;
      const u1 = (fc + 1) / t.columns;
      const v0 = 1 - (fr + 1) / t.rows;
      const v1 = 1 - fr / t.rows;
      const i = pos.length / 3;
      pos.push(c * s, -(r + 1) * s, 0, (c + 1) * s, -(r + 1) * s, 0);
      pos.push((c + 1) * s, -r * s, 0, c * s, -r * s, 0);
      uv.push(u0, v0, u1, v0, u1, v1, u0, v1);
      index.push(i, i + 1, i + 2, i, i + 2, i + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(index);
  return g;
}

interface TerrainNode extends Node<THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>> {
  /** Tracks drawn as raised strips (see trackSegment), grown as `terrainTrack` adds segments. */
  tracks: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  drawn: number;
  /** terrainTracks array drawn; a new one (old segments dropped) forces a full redraw. */
  segs: readonly number[] | null;
}

/** Flat-shaded triangles, each colored by its steepness. */
function terrainGeometry(t: DeepReadonly<TerrainData>, origin: Vec3): THREE.BufferGeometry {
  const { positions, indices } = terrainMesh(t, origin);
  const pos = new Float32Array(indices.length * 3);
  const col = new Float32Array(indices.length * 3);
  const flat = new THREE.Color();
  const steep = new THREE.Color();
  setColor(flat, t.color);
  setColor(steep, t.steepColor);
  const minY = Math.cos(t.steep);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let i = 0; i < indices.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = (indices[i + k] as number) * 3;
      pos.set(positions.subarray(v, v + 3), (i + k) * 3);
    }
    a.fromArray(pos, i * 3);
    b.fromArray(pos, i * 3 + 3).sub(a);
    c.fromArray(pos, i * 3 + 6).sub(a);
    const face = b.cross(c).normalize().y < minY ? steep : flat;
    for (let k = 0; k < 3; k++) face.toArray(col, (i + k) * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/**
 * Track profile across a segment: offset in half-widths and kind (0 edge, 1 lip, 2 floor). The
 * floor is drawn just above the surface, between two lips (opaque ground would hide a floor
 * drawn at its real depth); shading and `markColor` read as the cut.
 */
const PROFILE = [
  [-2, 0],
  [-1.5, 1],
  [-1, 2],
  [1, 2],
  [1.5, 1],
  [2, 0],
] as const;
/** Height of edges and floor above the surface, in track depths. */
const LIFT = 0.02;
/** Floats per track segment: 5 quads of 2 triangles. */
const TRACK_FLOATS = (PROFILE.length - 1) * 6 * 3;

const CAM2 = [Transform2D, Camera2D] as const;
const CAM3 = [Transform3D, Camera3D] as const;

/** Corners of each profile quad: (segment end, profile point offset). */
const QUAD = [0, 0, 0, 1, 1, 0, 1, 0, 0, 1, 1, 1];

/**
 * Writes track segment `k` (an offset into `segs`) at `at` in pos/col: depth faded by its
 * life, floor blending from `mark` (fresh) to `base` (healed).
 */
function trackSegment(
  t: DeepReadonly<TerrainData>,
  origin: Vec3,
  segs: readonly number[],
  k: number,
  now: number,
  pos: Float32Array,
  col: Float32Array,
  at: number,
  base: THREE.Color,
  mark: THREE.Color,
): void {
  const x0 = segs[k] as number;
  const z0 = segs[k + 1] as number;
  const x1 = segs[k + 2] as number;
  const z1 = segs[k + 3] as number;
  const h = segs[k + 4] as number;
  const life = trackLife(t, segs[k + 6] as number, now);
  const depth = Math.abs(segs[k + 5] as number) * life;
  const len = Math.hypot(x1 - x0, z1 - z0) || 1;
  const sx = (z1 - z0) / len;
  const sz = -(x1 - x0) / len;
  let o = at;
  for (let p = 0; p < PROFILE.length - 1; p++) {
    for (let c = 0; c < QUAD.length; c += 2) {
      const [side, kind] = PROFILE[p + (QUAD[c + 1] as number)] as readonly [number, number];
      const x = (QUAD[c] ? x1 : x0) + sx * side * h;
      const z = (QUAD[c] ? z1 : z0) + sz * side * h;
      pos[o] = x - origin.x;
      pos[o + 1] = terrainFacet(t, origin, x, z) - origin.y + (kind === 1 ? t.lip : LIFT) * depth;
      pos[o + 2] = z - origin.z;
      const m = kind === 2 ? life : 0;
      col[o] = base.r + (mark.r - base.r) * m;
      col[o + 1] = base.g + (mark.g - base.g) * m;
      col[o + 2] = base.b + (mark.b - base.b) * m;
      o += 3;
    }
  }
}

interface ParticleNode
  extends Node<THREE.InstancedMesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>> {
  max: number;
  alpha: THREE.InstancedBufferAttribute;
}

/** instanceColor carries rgb only: an `instanceAlpha` attribute fades each particle. */
function fadeAlpha(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.vertexShader = `attribute float instanceAlpha;\n${shader.vertexShader}`.replace(
    '#include <color_vertex>',
    '#include <color_vertex>\nvColor.a = instanceAlpha;',
  );
}

interface TextNode extends Node<THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>> {
  /** Only grows (power-of-two sizes): changing text redraws in place and reuses the texture. */
  canvas: HTMLCanvasElement;
  align: string;
  /** Width / height of the drawn text block, and its line count. */
  aspect: number;
  lines: number;
}

/** Canvas pixels per text line. */
const LINE_PX = 64;

function canvasTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return map;
}

const pow2 = (n: number) => 2 ** Math.ceil(Math.log2(n));

/**
 * Rasterizes white text (tinted by the material) into the canvas's top-left corner; returns
 * width/height, line count, the used fraction of the canvas, and whether the canvas grew.
 */
function drawText(canvas: HTMLCanvasElement, text: string, align: string) {
  const lines = text.split('\n');
  const font = `bold ${LINE_PX * 0.8}px sans-serif`;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.font = font;
  let w = 1;
  for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
  w = Math.ceil(w) + 4;
  const h = LINE_PX * lines.length;
  const grew = w > canvas.width || h > canvas.height;
  if (grew) {
    canvas.width = Math.max(canvas.width, pow2(w));
    canvas.height = Math.max(canvas.height, pow2(h));
  } else ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = font; // resizing resets the context state
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.textAlign = align === 'left' ? 'left' : align === 'right' ? 'right' : 'center';
  const x = align === 'left' ? 2 : align === 'right' ? w - 2 : w / 2;
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i] as string, x, LINE_PX * (i + 0.5));
  const u = w / canvas.width;
  const v = h / canvas.height;
  return { aspect: w / h, lines: lines.length, u, v, grew };
}

const UNIT: Record<string, () => THREE.BufferGeometry> = {
  box: () => new THREE.BoxGeometry(1, 1, 1),
  sphere: () => new THREE.SphereGeometry(0.5, 32, 16),
  plane: () => new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
  capsule: () => new THREE.CapsuleGeometry(0.5, 1, 8, 16),
  cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 32),
  cone: () => new THREE.ConeGeometry(0.5, 1, 7),
  ico: () => new THREE.IcosahedronGeometry(0.5, 1),
};

/** Low-poly shapes drawn with flat faces. */
const FACETED = new Set(['cone', 'ico']);

const ORIGIN2 = Transform2D.create();

/** Directional shadows cover a box this wide (m), centered ahead of the camera. */
const SHADOW_SIZE = 60;

/** Sharper shadows over a box that `aimShadow` keeps around the view. */
function setupShadow(light: THREE.DirectionalLight): void {
  light.castShadow = true;
  const { shadow } = light;
  shadow.mapSize.set(2048, 2048);
  shadow.normalBias = 0.02;
  const cam = shadow.camera;
  cam.left = cam.bottom = -SHADOW_SIZE / 2;
  cam.right = cam.top = SHADOW_SIZE / 2;
  cam.near = 0.5;
  cam.far = SHADOW_SIZE * 3;
}

/** Keeps the light's direction `dir` (normalized) but centers its shadow box on `center`. */
// ponytail: no texel snapping, so shadow edges can shimmer while the camera moves.
function aimShadow(light: THREE.DirectionalLight, dir: THREE.Vector3, center: THREE.Vector3) {
  light.target.position.copy(center);
  light.position.copy(center).addScaledVector(dir, -SHADOW_SIZE);
}

/** Shortest signed angle from a to b, in (-π, π]. */
const angleDelta = (a: number, b: number) => {
  const d = (b - a) % (2 * Math.PI);
  return d > Math.PI ? d - 2 * Math.PI : d <= -Math.PI ? d + 2 * Math.PI : d;
};

const setColor = (target: THREE.Color, c: Color) =>
  target.setRGB(c.r, c.g, c.b, THREE.SRGBColorSpace);

/** Mirrors ECS render components into a three.js scene, interpolating between fixed steps. */
export class Renderer {
  readonly gl: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  private readonly perspective = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  private readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
  private readonly defaultLights = new THREE.Group();
  private readonly geometries = new Map<string, THREE.BufferGeometry>();
  private readonly spriteGeometry = new THREE.PlaneGeometry(1, 1);
  private readonly prev = new Map<Entity, Prev>();
  private readonly meshes = new Map<Entity, Node<THREE.Object3D>>();
  private readonly sprites = new Map<Entity, SpriteNode>();
  private readonly lights = new Map<Entity, Node<THREE.Light>>();
  private readonly texts = new Map<Entity, TextNode>();
  private readonly tilemaps = new Map<Entity, TilemapNode>();
  private readonly terrains = new Map<Entity, TerrainNode>();
  private readonly particles = new Map<Entity, ParticleNode>();
  private readonly dummy = new THREE.Object3D();
  private readonly background = new THREE.Color(0x1b1d26);
  private readonly fog = new THREE.Fog(this.background, 0, 1);
  private readonly tint = new THREE.Color();
  private readonly mark = new THREE.Color();
  /** Screen-space overlay (Text and Sprite with `screen: true`), drawn after the scene. */
  private readonly hud = new THREE.Scene();
  private readonly hudCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -100, 100);
  private stamp = 0;
  /** Created on the first frame a Camera3D asks for bloom. */
  private post?: {
    composer: EffectComposer;
    scene: RenderPass;
    bloom: UnrealBloomPass;
    w: number;
    h: number;
    dpr: number;
  };
  private bloom = 0;
  private readonly w2 = Transform2D.create();
  private readonly up2 = Transform2D.create();
  private readonly w3 = Transform3D.create();
  private readonly up3 = Transform3D.create();
  private readonly size = new THREE.Vector2();
  private readonly sun = new THREE.DirectionalLight(0xffffff, 2);
  private readonly sunDir = new THREE.Vector3(-5, -10, -7).normalize();
  private readonly lightDir = new THREE.Vector3();
  /** Point the shadow box is centered on (ahead of the 3D camera). */
  private readonly view = new THREE.Vector3();
  /** Reflections for metallic meshes, made on first use (none in the scene otherwise). */
  private env?: THREE.Texture;

  constructor(
    private readonly world: World,
    canvas: HTMLCanvasElement,
    private readonly dimension: '2d' | '3d',
  ) {
    this.gl = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.gl.shadowMap.enabled = true;
    this.scene.background = this.background;
    setupShadow(this.sun);
    const hemi = new THREE.HemisphereLight(0xffffff, 0x445566, 1);
    this.defaultLights.add(hemi, this.sun, this.sun.target);
    this.scene.add(this.defaultLights);
    this.perspective.position.set(0, 5, 10);
    this.perspective.lookAt(0, 0, 0);
  }

  /** Snapshot transforms; call right before each `world.step()` so render can interpolate. */
  capture(): void {
    this.world.each([Transform3D], (e, t) => {
      const s = this.prevOf(e);
      vec3.copy(t.position, s.p);
      quat.copy(t.rotation, s.q);
    });
    this.world.each([Transform2D], (e, t) => {
      const s = this.prevOf(e);
      s.p.x = t.position.x;
      s.p.y = t.position.y;
      s.a = t.rotation;
    });
    for (const e of this.prev.keys()) if (!this.world.alive(e)) this.prev.delete(e);
  }

  /** Resolves once every asset requested so far has loaded. */
  async ready(): Promise<void> {
    await loaded();
  }

  /** Draws the world; `alpha` in [0,1] blends from the last capture to the current state. */
  render(alpha = 1): void {
    this.stamp++;
    this.resize();
    this.syncMeshes(alpha);
    this.syncSprites(alpha);
    this.syncTilemaps(alpha);
    this.syncTerrains();
    const camera = this.camera(alpha);
    this.syncLights(alpha);
    this.syncTexts(alpha, camera);
    this.syncParticles(camera);
    if (this.bloom > 0) this.postProcess(camera);
    else this.gl.render(this.scene, camera);
    if (this.hud.children.length > 0) {
      this.gl.autoClear = false;
      this.gl.clearDepth();
      this.gl.render(this.hud, this.hudCamera);
      this.gl.autoClear = true;
    }
  }

  /** Frees every GPU resource this renderer made; it must not render afterwards. */
  dispose(): void {
    for (const nodes of [
      this.meshes,
      this.sprites,
      this.lights,
      this.texts,
      this.tilemaps,
      this.terrains,
      this.particles,
    ] as Map<Entity, Node<THREE.Object3D>>[]) {
      for (const n of nodes.values()) this.drop(n);
      nodes.clear();
    }
    for (const g of this.geometries.values()) g.dispose();
    this.geometries.clear();
    this.spriteGeometry.dispose();
    this.sun.dispose();
    this.env?.dispose();
    this.post?.composer.dispose();
    this.post?.bloom.dispose();
    this.gl.dispose();
  }

  private prevOf(e: Entity): Prev {
    let s = this.prev.get(e);
    if (!s) {
      s = { p: vec3(), q: quat(), a: 0 };
      this.prev.set(e, s);
    }
    return s;
  }

  /** `e`'s transform interpolated from the last capture, into `out`. */
  private local3(e: Entity, t: Pose3D, alpha: number, out: Pose3D): Pose3D {
    const s = alpha < 1 ? this.prev.get(e) : undefined;
    if (s) {
      vec3.lerp(s.p, t.position, alpha, out.position);
      quat.slerp(s.q, t.rotation, alpha, out.rotation);
    } else {
      vec3.copy(t.position, out.position);
      quat.copy(t.rotation, out.rotation);
    }
    vec3.copy(t.scale, out.scale);
    return out;
  }

  private local2(e: Entity, t: Pose2D, alpha: number, out: Pose2D): Pose2D {
    const s = alpha < 1 ? this.prev.get(e) : undefined;
    out.position.x = s ? s.p.x + (t.position.x - s.p.x) * alpha : t.position.x;
    out.position.y = s ? s.p.y + (t.position.y - s.p.y) * alpha : t.position.y;
    out.rotation = s ? s.a + angleDelta(s.a, t.rotation) * alpha : t.rotation;
    out.scale.x = t.scale.x;
    out.scale.y = t.scale.y;
    return out;
  }

  /** Interpolated world pose (Parent chain applied); shared scratch, use before the next call. */
  private pose3(e: Entity, t: Pose3D, alpha: number): Pose3D {
    const out = this.local3(e, t, alpha, this.w3);
    for (let p = parentOf(this.world, e, Transform3D), d = 0; p && d < 64; d++) {
      const pt = this.world.get(p, Transform3D) as Pose3D;
      compose3D(this.local3(p, pt, alpha, this.up3), out, out);
      p = parentOf(this.world, p, Transform3D);
    }
    return out;
  }

  private pose2(e: Entity, t: Pose2D, alpha: number): Pose2D {
    const out = this.local2(e, t, alpha, this.w2);
    for (let p = parentOf(this.world, e, Transform2D), d = 0; p && d < 64; d++) {
      const pt = this.world.get(p, Transform2D) as Pose2D;
      compose2D(this.local2(p, pt, alpha, this.up2), out, out);
      p = parentOf(this.world, p, Transform2D);
    }
    return out;
  }

  private place3(e: Entity, t: Pose3D, alpha: number, o: THREE.Object3D): Pose3D {
    const w = this.pose3(e, t, alpha);
    o.position.set(w.position.x, w.position.y, w.position.z);
    o.quaternion.set(w.rotation.x, w.rotation.y, w.rotation.z, w.rotation.w);
    return w;
  }

  /** 2D pose; `layer` sets draw order (and a tiny z so equal layers still sort). */
  private place2(e: Entity, t: Pose2D, alpha: number, o: THREE.Object3D, layer: number): Pose2D {
    const w = this.pose2(e, t, alpha);
    o.position.set(w.position.x, w.position.y, layer * 0.01);
    o.rotation.set(0, 0, w.rotation);
    o.renderOrder = layer;
    return w;
  }

  private syncMeshes(alpha: number): void {
    this.world.each([Transform3D, Mesh], (e, t, m) => {
      let n = this.meshes.get(e);
      const key = m.model || m.shape;
      if (!n || n.key !== key) {
        if (n) this.drop(n);
        const obj = m.model
          ? this.model(m.model)
          : new THREE.Mesh(
              this.geometry(m.shape),
              new THREE.MeshStandardMaterial({ flatShading: FACETED.has(m.shape) }),
            );
        obj.castShadow = obj.receiveShadow = true;
        this.scene.add(obj);
        n = { obj, key, stamp: 0 };
        this.meshes.set(e, n);
      }
      n.stamp = this.stamp;
      if (n.obj instanceof THREE.Mesh) {
        const mat = n.obj.material as THREE.MeshStandardMaterial;
        setColor(mat.color, m.color);
        mat.opacity = m.color.a;
        mat.transparent = m.color.a < 1;
        mat.roughness = m.roughness;
        mat.metalness = m.metalness;
        // Metals mirror their surroundings: with no environment they render almost black.
        mat.envMap = m.metalness > 0 ? this.environment() : null;
        mat.emissive.copy(mat.color);
        mat.emissiveIntensity = m.emissive;
      }
      const { scale } = this.place3(e, t, alpha, n.obj);
      n.obj.scale.set(scale.x * m.size.x, scale.y * m.size.y, scale.z * m.size.z);
      const anim = this.world.get(e, Animator);
      if (anim && 'mixer' in n.obj.userData) this.pose(n.obj.userData as ModelData, anim, m.model);
    });
    this.sweep(this.meshes);
  }

  /** Applies the Animator's clip at its time (no mixer clock: the simulation drives it). */
  private pose(u: ModelData, a: { clip: string; loop: boolean; time: number }, url: string) {
    if (u.clip !== a.clip) {
      u.clip = a.clip;
      u.mixer.stopAllAction();
      const clip = a.clip ? u.clips.find((c) => c.name === a.clip) : u.clips[0];
      if (!clip) {
        const names = u.clips.map((c) => c.name).join(', ');
        console.error(`Animator: ${url} has no clip "${a.clip}" (clips: ${names})`);
      }
      u.action = clip ? u.mixer.clipAction(clip).play() : null;
    }
    if (!u.action) return;
    const d = u.action.getClip().duration || 1;
    u.action.time = a.loop ? ((a.time % d) + d) % d : Math.min(Math.max(a.time, 0), d);
    u.mixer.update(0);
  }

  private environment(): THREE.Texture {
    if (!this.env) {
      const pmrem = new THREE.PMREMGenerator(this.gl);
      this.env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      pmrem.dispose();
    }
    return this.env;
  }

  /** Group that receives a clone of the glTF scene once loaded. */
  private model(url: string): THREE.Group {
    const group = new THREE.Group();
    loadModel(url).then(
      (gltf) => {
        // SkeletonUtils keeps skinned meshes bound to their own cloned bones.
        const scene = cloneSkinned(gltf.scene);
        if (gltf.animations.length > 0) {
          const model: ModelData = {
            mixer: new THREE.AnimationMixer(scene),
            clips: gltf.animations,
            clip: null,
            action: null,
          };
          group.userData = model;
        }
        scene.traverse((o) => {
          o.castShadow = o.receiveShadow = true;
        });
        group.add(scene);
      },
      (err: unknown) => console.error(`Mesh.model: ${String(err)}`),
    );
    return group;
  }

  private syncSprites(alpha: number): void {
    const { width, height } = this.gl.domElement;
    const aspect = width / Math.max(height, 1);
    this.world.each([Transform2D, Sprite], (e, t, s) => {
      let n = this.sprites.get(e);
      if (!n || n.key !== s.image) {
        if (n) this.drop(n);
        const mat = new THREE.MeshBasicMaterial({
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const obj = new THREE.Mesh(this.spriteGeometry, mat);
        const node: SpriteNode = { obj, key: s.image, stamp: 0, px: null };
        if (s.image) {
          obj.visible = false;
          loadTexture(s.image).then(
            (base) => {
              const tex = base.clone();
              tex.needsUpdate = true;
              mat.map = tex;
              mat.needsUpdate = true;
              const img = base.image as { width: number; height: number };
              node.px = { w: img.width, h: img.height };
              obj.visible = true;
            },
            (err: unknown) => console.error(`Sprite.image: ${String(err)}`),
          );
        }
        n = node;
        this.sprites.set(e, n);
      }
      n.stamp = this.stamp;
      const { obj, px } = n;
      const parent = s.screen ? this.hud : this.scene;
      if (obj.parent !== parent) parent.add(obj);
      setColor(obj.material.color, s.color);
      obj.material.opacity = s.color.a;
      let w = s.size.x;
      let h = s.size.y;
      const tex = obj.material.map;
      if (px && tex) {
        w = px.w / s.columns / s.pixelsPerUnit;
        h = px.h / s.rows / s.pixelsPerUnit;
        const col = s.frame % s.columns;
        const row = Math.floor(s.frame / s.columns) % s.rows;
        tex.repeat.set(1 / s.columns, 1 / s.rows);
        tex.offset.set(col / s.columns, 1 - (row + 1) / s.rows);
      }
      const { scale } = this.place2(e, t, alpha, obj, s.layer);
      // Screen sprite: same units as screen Text (tenths of the screen height).
      const k = s.screen ? 0.2 : 1;
      const ax = s.screen ? k / aspect : 1;
      const sw = w * ax * scale.x;
      obj.scale.set(sw * (s.flipX ? -1 : 1), h * k * scale.y, 1);
      if (s.align !== 'center') obj.translateX(s.align === 'left' ? sw / 2 : -sw / 2);
    });
    this.sweep(this.sprites);
  }

  private syncTilemaps(alpha: number): void {
    this.world.each([Transform2D, Tilemap], (e, t, m) => {
      let n = this.tilemaps.get(e);
      if (!n || n.key !== m.image) {
        if (n) this.drop(n);
        const mat = new THREE.MeshBasicMaterial({
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const obj = new THREE.Mesh(new THREE.BufferGeometry(), mat);
        this.scene.add(obj);
        if (m.image) {
          obj.visible = false;
          loadTexture(m.image).then(
            (base) => {
              mat.map = base.clone();
              mat.map.needsUpdate = true;
              mat.needsUpdate = true;
              obj.visible = true;
            },
            (err: unknown) => console.error(`Tilemap.image: ${String(err)}`),
          );
        }
        n = { obj, key: m.image, stamp: 0, tiles: [], size: 0, chars: '', columns: 0, rows: 0 };
        this.tilemaps.set(e, n);
      }
      n.stamp = this.stamp;
      if (
        n.tiles !== m.tiles ||
        n.size !== m.size ||
        n.chars !== m.chars ||
        n.columns !== m.columns ||
        n.rows !== m.rows
      ) {
        n.obj.geometry.dispose();
        n.obj.geometry = tileGeometry(m);
        Object.assign(n, { tiles: m.tiles, size: m.size, chars: m.chars });
        Object.assign(n, { columns: m.columns, rows: m.rows });
      }
      setColor(n.obj.material.color, m.color);
      n.obj.material.opacity = m.color.a;
      const { scale } = this.place2(e, t, alpha, n.obj, m.layer);
      n.obj.scale.set(scale.x, scale.y, 1);
    });
    this.sweep(this.tilemaps);
  }

  /** Terrains are static: built once at their position; tracks grow as they are made. */
  private syncTerrains(): void {
    this.world.each([Transform3D, Terrain], (e, t, m) => {
      let n = this.terrains.get(e);
      if (!n) {
        const mat = new THREE.MeshStandardMaterial({ flatShading: true, vertexColors: true });
        const obj = new THREE.Mesh(terrainGeometry(m, t.position), mat);
        obj.receiveShadow = true;
        obj.position.set(t.position.x, t.position.y, t.position.z);
        const tracks = new THREE.Mesh(
          new THREE.BufferGeometry(),
          new THREE.MeshStandardMaterial({
            flatShading: true,
            vertexColors: true,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -4,
            side: THREE.DoubleSide, // winding follows the track direction
          }),
        );
        tracks.receiveShadow = true;
        tracks.frustumCulled = false; // drawn range grows; the terrain bounds it anyway
        obj.add(tracks);
        this.scene.add(obj);
        n = { obj, key: '', stamp: 0, tracks, drawn: 0, segs: null };
        this.terrains.set(e, n);
      }
      n.stamp = this.stamp;
      n.obj.material.roughness = n.tracks.material.roughness = m.roughness;
      const segs = terrainTracks(this.world, e);
      const count = segs.length / TRACK_STRIDE;
      // Fading tracks change every frame (few: healed ones are pruned); a new array = oldest dropped.
      if (m.heal > 0 || segs !== n.segs) n.drawn = 0;
      n.segs = segs;
      if (count > n.drawn || (m.heal > 0 && count === 0)) {
        const g = n.tracks.geometry;
        let pos = g.getAttribute('position') as THREE.BufferAttribute | undefined;
        let col = g.getAttribute('color') as THREE.BufferAttribute | undefined;
        if (!pos || !col || pos.array.length < count * TRACK_FLOATS) {
          const cap = Math.max(256, 2 ** Math.ceil(Math.log2(count))) * TRACK_FLOATS;
          const p = new Float32Array(cap);
          const c = new Float32Array(cap);
          if (pos && col) {
            p.set(pos.array as Float32Array);
            c.set(col.array as Float32Array);
          }
          pos = new THREE.BufferAttribute(p, 3).setUsage(THREE.DynamicDrawUsage);
          col = new THREE.BufferAttribute(c, 3).setUsage(THREE.DynamicDrawUsage);
          g.setAttribute('position', pos);
          g.setAttribute('color', col);
        }
        setColor(this.tint, m.color);
        setColor(this.mark, m.markColor);
        for (let i = n.drawn; i < count; i++) {
          trackSegment(
            m,
            t.position,
            segs,
            i * TRACK_STRIDE,
            this.world.time,
            pos.array as Float32Array,
            col.array as Float32Array,
            i * TRACK_FLOATS,
            this.tint,
            this.mark,
          );
        }
        pos.addUpdateRange(n.drawn * TRACK_FLOATS, (count - n.drawn) * TRACK_FLOATS);
        col.addUpdateRange(n.drawn * TRACK_FLOATS, (count - n.drawn) * TRACK_FLOATS);
        pos.needsUpdate = col.needsUpdate = true;
        g.setDrawRange(0, (count * TRACK_FLOATS) / 3);
        n.drawn = count;
      }
    });
    this.sweep(this.terrains);
  }

  /** Particles are camera-facing quads; size and color blend over their life. */
  private syncParticles(camera: THREE.Camera): void {
    this.world.each([Particles], (e, p) => {
      const pool = particlesOf(this.world, e);
      let n = this.particles.get(e);
      if (!n || n.max !== p.max) {
        if (n) this.drop(n);
        const mat = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false });
        mat.onBeforeCompile = fadeAlpha;
        const alpha = new THREE.InstancedBufferAttribute(new Float32Array(p.max), 1);
        const geometry = new THREE.PlaneGeometry(1, 1).setAttribute('instanceAlpha', alpha);
        const obj = new THREE.InstancedMesh(geometry, mat, p.max);
        obj.frustumCulled = false;
        obj.setColorAt(0, this.tint); // instanceColor must exist when fadeAlpha's shader compiles
        this.scene.add(obj);
        n = { obj, key: '', stamp: 0, max: p.max, alpha };
        this.particles.set(e, n);
      }
      n.stamp = this.stamp;
      const { obj } = n;
      obj.count = pool?.count ?? 0;
      obj.renderOrder = p.layer;
      const d = this.dummy;
      d.quaternion.copy(camera.quaternion);
      const data = pool?.data;
      for (let i = 0; data && i < obj.count; i++) {
        const o = i * PARTICLE_STRIDE;
        const k = Math.min((data[o + 6] as number) / p.lifetime, 1);
        d.position.set(data[o] as number, data[o + 1] as number, data[o + 2] as number);
        d.scale.setScalar(Math.max(p.size + (p.endSize - p.size) * k, 1e-4));
        d.updateMatrix();
        obj.setMatrixAt(i, d.matrix);
        const c = p.color;
        const f = p.endColor;
        this.tint.setRGB(
          c.r + (f.r - c.r) * k,
          c.g + (f.g - c.g) * k,
          c.b + (f.b - c.b) * k,
          THREE.SRGBColorSpace,
        );
        obj.setColorAt(i, this.tint);
        n.alpha.setX(i, c.a + (f.a - c.a) * k);
      }
      obj.instanceMatrix.needsUpdate = true;
      n.alpha.needsUpdate = true;
      if (obj.instanceColor) obj.instanceColor.needsUpdate = true;
    });
    this.sweep(this.particles);
  }

  private syncTexts(alpha: number, camera: THREE.Camera): void {
    const { width, height } = this.gl.domElement;
    const aspect = width / Math.max(height, 1);
    this.world.each([Text], (e, t) => {
      let n = this.texts.get(e);
      if (!n) {
        const canvas = document.createElement('canvas');
        const mat = new THREE.MeshBasicMaterial({
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const obj = new THREE.Mesh(this.spriteGeometry, mat);
        n = { obj, key: '', stamp: 0, canvas, align: '', aspect: 1, lines: 1 };
        this.texts.set(e, n);
      }
      n.stamp = this.stamp;
      const { obj } = n;
      const parent = t.screen ? this.hud : this.scene;
      if (obj.parent !== parent) parent.add(obj);
      if (n.key !== t.text || n.align !== t.align) {
        const d = drawText(n.canvas, t.text, t.align);
        n.aspect = d.aspect;
        n.lines = d.lines;
        n.key = t.text;
        n.align = t.align;
        if (d.grew || !obj.material.map) {
          // A resized canvas needs a new GPU texture: three.js cannot grow one in place.
          obj.material.map?.dispose();
          obj.material.map = canvasTexture(n.canvas);
          obj.material.needsUpdate = true;
        } else obj.material.map.needsUpdate = true;
        obj.material.map.repeat.set(d.u, d.v);
        obj.material.map.offset.set(0, 1 - d.v);
      }
      setColor(obj.material.color, t.color);
      obj.material.opacity = t.color.a;
      // Screen text: [-1, 1] on both axes, size in tenths of the screen height.
      const k = t.screen ? 0.2 : 1;
      const h = t.size * n.lines * k;
      const w = h * n.aspect;
      const shift = (t.align === 'left' ? w : t.align === 'right' ? -w : 0) / 2;
      const t2 = this.world.get(e, Transform2D);
      const t3 = t.screen ? undefined : this.world.get(e, Transform3D);
      if (t3) {
        const { scale } = this.place3(e, t3, alpha, obj);
        if (t.billboard) obj.quaternion.copy(camera.quaternion);
        obj.translateX(shift * scale.x);
        obj.scale.set(w * scale.x, h * scale.y, 1);
        return;
      }
      const { scale } = this.place2(e, t2 ?? ORIGIN2, alpha, obj, t.layer);
      obj.renderOrder += 0.5; // text over sprites of the same layer
      const sx = scale.x;
      const sy = scale.y;
      const ax = t.screen ? 1 / aspect : 1;
      obj.translateX(shift * ax * sx);
      obj.scale.set(w * ax * sx, h * sy, 1);
    });
    this.sweep(this.texts);
  }

  private syncLights(alpha: number): void {
    let count = 0;
    this.world.each([Light], (e, l) => {
      count++;
      let n = this.lights.get(e);
      if (!n || n.key !== l.kind) {
        if (n) this.drop(n);
        const obj =
          l.kind === 'directional'
            ? new THREE.DirectionalLight()
            : l.kind === 'point'
              ? new THREE.PointLight()
              : new THREE.AmbientLight();
        if (obj instanceof THREE.DirectionalLight) {
          setupShadow(obj);
          this.scene.add(obj.target);
        }
        this.scene.add(obj);
        n = { obj, key: l.kind, stamp: 0 };
        this.lights.set(e, n);
      }
      n.stamp = this.stamp;
      setColor(n.obj.color, l.color);
      n.obj.intensity = l.intensity;
      const t = this.world.get(e, Transform3D);
      if (t) this.place3(e, t, alpha, n.obj);
      if (n.obj instanceof THREE.DirectionalLight) {
        // Directional: only its rotation matters; the shadow box follows the view.
        this.lightDir.set(0, 0, -1).applyQuaternion(n.obj.quaternion);
        aimShadow(n.obj, this.lightDir, this.view);
      }
    });
    this.sweep(this.lights);
    this.defaultLights.visible = count === 0;
    aimShadow(this.sun, this.sunDir, this.view);
  }

  private camera(alpha: number): THREE.Camera {
    const { width, height } = this.gl.domElement;
    const aspect = width / Math.max(height, 1);
    if (this.dimension === '2d') {
      let half = 5;
      let x = 0;
      let y = 0;
      const e2 = this.first(CAM2);
      const c2 = e2 && this.world.get(e2, Camera2D);
      if (e2 && c2) {
        half = Math.max(c2.height, c2.width / aspect) / 2;
        const { position } = this.pose2(e2, this.world.get(e2, Transform2D) as Pose2D, alpha);
        x = position.x;
        y = position.y;
      }
      const o = this.ortho;
      o.left = -half * aspect;
      o.right = half * aspect;
      o.top = half;
      o.bottom = -half;
      o.position.set(x, y, 100);
      o.updateProjectionMatrix();
      return o;
    }
    const cam = this.perspective;
    this.bloom = 0;
    const e3 = this.first(CAM3);
    const c = e3 && this.world.get(e3, Camera3D);
    if (e3 && c) {
      const t = this.world.get(e3, Transform3D) as Pose3D;
      cam.fov = c.fov;
      cam.near = c.near;
      cam.far = c.far;
      this.place3(e3, t, alpha, cam);
      setColor(this.background, c.background);
      this.fog.color.copy(this.background);
      this.scene.fog = c.fog > 0 ? this.fog : null;
      this.fog.far = c.fog;
      this.fog.near = c.fog * 0.3;
      this.bloom = c.bloom;
    }
    cam.aspect = aspect;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    cam.getWorldDirection(this.view);
    this.view.multiplyScalar(SHADOW_SIZE / 3).add(cam.position);
    return cam;
  }

  /** The camera in use: the first one in entity order, as mouse() and the audio listener pick. */
  private first(terms: readonly Term[]): Entity | 0 {
    this.found = 0;
    this.world.each(terms, this.pick);
    return this.found;
  }

  private found: Entity | 0 = 0;
  private readonly pick = (e: Entity): void => {
    if (!this.found || e < this.found) this.found = e;
  };

  private postProcess(camera: THREE.Camera): void {
    const size = this.gl.getSize(this.size);
    if (!this.post) {
      const composer = new EffectComposer(this.gl);
      const scene = new RenderPass(this.scene, camera);
      const bloom = new UnrealBloomPass(size.clone(), 1, 0.4, 0.6);
      composer.addPass(scene);
      composer.addPass(bloom);
      composer.addPass(new OutputPass());
      this.post = { composer, scene, bloom, w: 0, h: 0, dpr: 0 };
    }
    const p = this.post;
    const dpr = this.gl.getPixelRatio();
    if (p.w !== size.x || p.h !== size.y || p.dpr !== dpr) {
      p.w = size.x;
      p.h = size.y;
      p.dpr = dpr;
      p.composer.setPixelRatio(this.gl.getPixelRatio());
      p.composer.setSize(size.x, size.y);
    }
    p.scene.camera = camera;
    p.bloom.strength = this.bloom;
    p.composer.render();
  }

  private resize(): void {
    // Re-read each frame (monitor change, zoom); capped: 3x phones would draw 9x the pixels.
    const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 2);
    if (this.gl.getPixelRatio() !== dpr) this.gl.setPixelRatio(dpr);
    const c = this.gl.domElement;
    const w = c.clientWidth;
    const h = c.clientHeight;
    const size = this.gl.getSize(this.size);
    if (w > 0 && h > 0 && (size.x !== w || size.y !== h)) this.gl.setSize(w, h, false);
  }

  private geometry(shape: string): THREE.BufferGeometry {
    let g = this.geometries.get(shape);
    if (!g) {
      const make = UNIT[shape];
      if (!make)
        throw new Error(`Mesh: unknown shape "${shape}" (use ${Object.keys(UNIT).join(', ')})`);
      g = make();
      this.geometries.set(shape, g);
    }
    return g;
  }

  private sweep<T extends THREE.Object3D>(nodes: Map<Entity, Node<T>>): void {
    for (const [e, n] of nodes) {
      if (n.stamp === this.stamp) continue;
      this.drop(n);
      nodes.delete(e);
      if (!this.world.alive(e)) this.prev.delete(e);
    }
  }

  private drop(n: Node<THREE.Object3D>): void {
    n.obj.removeFromParent();
    if (n.obj instanceof THREE.DirectionalLight) n.obj.target.removeFromParent();
    if (n.obj instanceof THREE.Light) n.obj.dispose(); // its shadow map
    if (n.obj instanceof THREE.Mesh) {
      if (
        n.obj.geometry !== this.spriteGeometry &&
        ![...this.geometries.values()].includes(n.obj.geometry)
      )
        n.obj.geometry.dispose();
      const mat = n.obj.material as THREE.Material & { map?: THREE.Texture | null };
      mat.map?.dispose();
      mat.dispose();
      for (const child of n.obj.children) {
        if (!(child instanceof THREE.Mesh)) continue;
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    // Frees instanceMatrix/instanceColor GPU buffers (three releases them only on this event).
    if (n.obj instanceof THREE.InstancedMesh) n.obj.dispose();
  }
}
