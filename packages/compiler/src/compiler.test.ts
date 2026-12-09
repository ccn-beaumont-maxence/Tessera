import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ComponentType,
  Strings,
  type System,
  Timer,
  Timers,
  Transform2D,
  Transform3D,
  vec2,
  vec3,
  World,
} from '@tessera/core';
import { addPhysics, Collider, RigidBody } from '@tessera/physics';
import { afterAll, describe, expect, it } from 'vitest';
import { ENGINE } from './engine';
import { compile } from './index';

const err = (src: string) => {
  try {
    compile(src, 'game.tess');
  } catch (e) {
    return (e as Error).message;
  }
  return 'compiled';
};

describe('C++ reflexes', () => {
  it.each([
    ['#include "x.h"', 'game.tess:1:1: Tess has no #include'],
    ['system S(Health* h) {}', 'game.tess:1:16: Tess has no pointers: use `Health&`'],
    ['void f(Entity e) { e->x = 1; }', 'game.tess:1:21: Tess has no pointers: use `.`'],
    [
      'void f() { std::min(1, 2); }',
      'game.tess:1:12: Tess has no std::: use built-ins (std::min -> min',
    ],
    [
      'void f() { Entity e = new Enemy(); }',
      'game.tess:1:23: Tess has no `new`: use spawn("Prefab")',
    ],
    ['void f(Entity e) { delete e; }', 'Tess has no `delete`: use destroy(e)'],
    ['void f() { Entity e = nullptr; }', 'Tess has no nullptr: use `none`'],
    ['class Foo {}', 'Tess has no classes: use `component`'],
    ['struct Foo {}', 'Tess has no structs'],
    ['void f() { float x = Foo::bar; }', 'Tess has no `::`: use `.`'],
    ['void f(float x) { float y = &x; }', 'Tess has no address-of'],
    ['void f() { double d = 1; }', 'Tess has no double: use float'],
    ["void f() { log('a'); }", 'use double quotes'],
    ['void f() { float x = (float)1; }', 'use a function-style cast: float(x)'],
    ['void f() { int a = b[0]; }', 'Tess has no arrays'],
    ['template <T> void f() {}', 'Tess has no templates'],
    ['void f(int x) { switch (x) {} }', 'game.tess:1:17: Tess has no switch: use if / else if'],
    ['void f() { do {} while (true); }', 'Tess has no do-while'],
    ['enum State { A };', 'Tess has no enum: use constants'],
    ['void f() { int x = 0xFF; }', 'game.tess:1:20: Tess has no hex numbers: write 255'],
    ['void f() { int x = 3 & 1; }', 'Tess has no bitwise operators'],
    ['void f() { int x = 1 << 2; }', 'Tess has no bitwise operators'],
    ['int f() { retrun 1; }', 'game.tess:1:11: unknown statement "retrun" (did you mean return?)'],
    ['sytem S(Transform2D t) {}', 'unknown type "sytem" (did you mean system?)'],
    ['void f() { const float K = 2; K = 3; }', 'cannot write "K": constants are read-only'],
    ['void f(float x) { log(x.toString()); }', 'Tess has no toString: concatenate, "" + x'],
  ])('%s', (src, msg) => {
    expect(err(src)).toContain(msg);
  });
});

describe('type errors', () => {
  it.each([
    [
      'component H { float v; }\nsystem S(H h) { h.v = 1; }',
      'game.tess:2:17: cannot write "h.v": "h" is read-only; declare it "H& h"',
    ],
    ['system S(Transform2D t) { t.position = vec2(1, 2); }', 'declare it "Transform2D& t"'],
    ['void f() { float x = y; }', 'unknown name "y"'],
    ['void f() { float speed = 1; float x = sped; }', 'unknown name "sped" (did you mean speed?)'],
    ['void f() { vec3 v = vec2(1, 2); }', 'expected vec3, got vec2'],
    ['void f() { lenn(vec2(1, 2)); }', 'unknown function "lenn" (did you mean len?)'],
    [
      'component H { float v; }\nvoid f(Entity e) { get<H>(e).vv = 1; }',
      'H has no field "vv" (did you mean v?)',
    ],
    ['void f() { Floot x = 1; }', 'unknown type "Floot" (did you mean float?)'],
    ['void f() { if (vec2(1, 2)) {} }', 'condition must be bool, got vec2'],
    ['void f() { break; }', '`break` outside of a loop'],
    [
      'system S(Ray r) {}',
      'system parameter "r" must be Entity, a component or a resource (got Ray)',
    ],
    [
      'component H { float v; }\nvoid f() { loadScene("a.yaml", H); }',
      'loadScene keeps resources by name: loadScene("level2.yaml", Score)',
    ],
    ['float f() { return; }', 'return a float'],
    ['void f() { return 1; }', 'returns nothing'],
    ['system S(Entity e) {}', '`Entity` needs at least one component parameter'],
    ['event Hit { Entity t; }\nsystem S(Hit h) {}', 'must be Entity, a component or a resource'],
    ['void f() { vec2 a = vec2(1, 2) == vec2(1, 2); }', 'compare vec2 fields instead'],
    ['void f() { spawn(1); }', 'spawn needs a prefab name'],
    ['void f() { string k = "A"; spawn(k); }', 'compiled'],
    ['void f() { int in = 3; }', '"in" is reserved in JavaScript: rename it'],
    ['void f(float Math) {}', '"Math" is reserved in JavaScript'],
    ['float lerp(float a) { return a; }', '"lerp" is a built-in function: rename it'],
    ['void overlap() {}', '"overlap" is a built-in function'],
    [
      'float g() { return 1; }\nvoid f() { float g = g(); }',
      '"g" is a function: rename the variable',
    ],
    ['void f() { float Transform2D = 1; }', '"Transform2D" is a type: rename the variable'],
    [
      'vec2 walk(vec2 p, int n) { vec2 q = p + vec2(1, 0); if (n == 0) return q; return q + walk(q, n - 1); }',
      'recursive function "walk" cannot use vec2/vec3/quat/color values',
    ],
    [
      'vec2 a(int n) { return b(n); }\nvec2 b(int n) { return a(n - 1); }',
      'recursive function "a"',
    ],
    ['float f(vec2 p, int n) { if (n == 0) return p.x; return f(p, n - 1); }', 'compiled'],
    ['void f(Entity e, int n) { bool b = !e || n && true; }', 'compiled'],
    ['void f() { vec3 v = vec3(1, 2); }', 'vec3() takes 3 numbers or (vec2, z)'],
    ['void f() { vec3 v = vec3(vec2(1, 2), vec2(1, 2)); }', 'vec3() argument 2 must be a number'],
    ['void f() { quat q = euler(0, 0, 0); q *= q; }', 'quat *= quat is not supported'],
    ['void f() { spawn("A", 3); }', 'spawn overrides are component literals'],
    ['void f() { emit(3); }', 'emit takes one event literal'],
    ['void f() { auto x; }', '`auto` needs an initializer'],
    ['component H { float v; }\ncomponent H { float v; }', '"H" is already defined'],
    ['void f() { float x = 1; float x = 2; }', '"x" is already declared'],
    ['void f() { random(1); }', 'random() takes 0 or 2 arguments'],
    ['void f() { sqrt(1, 2); }', 'sqrt() takes 1 argument, got 2'],
    ['void f() { get(1); }', 'get needs a type'],
    [
      'void f() { Entity e = none; Transform2D t = get<Transform2D>(e); t.rotation = 1; }',
      'declare it "Transform2D& t"',
    ],
    ['void f() { float x = "a" * 2; }', 'string * int is not supported'],
    [
      'void g(Transform2D& t) {}\nsystem S(Transform2D t) { g(t); }',
      '"t" is Transform2D& but this argument is read-only',
    ],
    ['void f() { float x = 1 } ', 'expected ";"'],
    ['component C { float v = dt; }', 'dt is not available in defaults'],
    [
      'system S(RigidBody& b) { b.velocity = axis("move"); }',
      'expected vec3, got vec2: write vec3(v, 0)',
    ],
    ['void f() { float constructor = 1; float valueOf = constructor; }', 'compiled'],
    [
      'system S(Player p) {}',
      'game.tess:1:10: unknown type "Player": declare it, or add `using "./file.tess";`',
    ],
    [
      'component H { float v; }\nsystem S(H h) { for (Player p : query) {} }',
      'game.tess:2:22: unknown type "Player": declare it',
    ],
    ['void f(Entity e) { has<Player>(e); }', 'unknown type "Player": declare it'],
    ['system S() { for (Hit h : events<Hit>()) {} }', 'unknown type "Hit": declare it'],
    ['system S() { emit(Hit { v = 1 }); }', 'unknown type "Hit": declare it'],
  ])('%s', (src, msg) => {
    expect(err(src)).toContain(msg);
  });
});

// Compiled modules are imported through the Vite .tess plugin, like games are.
const dir = join(import.meta.dirname, '../.tmp');
let n = 0;
async function load(src: string): Promise<Record<string, unknown>> {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `t${n++}.tess`);
  writeFileSync(file, src);
  return import(/* @vite-ignore */ file);
}
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sys = (m: Record<string, unknown>, name: string) => m[name] as System;
const comp = (m: Record<string, unknown>, name: string) =>
  m[name] as ComponentType<Record<string, unknown>>;

describe('generated code', () => {
  it('follows the pointer in 2D and on the 3D ground', async () => {
    const m = await load(`
float groundT(Ray r) { return -r.origin.y / r.dir.y; }
system Aim(Transform3D& t) {
    auto r = mouseRay();
    t.position = r.origin + r.dir * groundT(r);
}
system Cursor(Transform2D& t) { t.position = mouse(); }
`);
    const w = new World();
    const e = w.spawn();
    w.add(e, Transform3D);
    w.add(e, Transform2D);
    w.addSystem(sys(m, 'Aim'), sys(m, 'Cursor'));
    w.step();
    const p = w.get(e, Transform3D)?.position;
    expect([p?.x, p?.y, p?.z].map((n) => Math.round((n ?? 9) * 1e6) / 1e6 + 0)).toEqual([0, 0, 0]);
    expect(w.get(e, Transform2D)?.position).toEqual({ x: 0, y: 0 });
  });

  it('plays, positions, stops sounds and sets volumes', async () => {
    const m = await load(`
resource Sfx { int id; }
system Noise(Transform3D t, Sfx& s) {
    s.id = play("https://x/boom.wav", t.position, 0.5, 2);
    play("https://x/a.wav");
    stop(s.id);
    volume("music", 0.3);
    music("");
}
`);
    const w = new World();
    w.add(w.spawn(), Transform3D);
    w.addSystem(sys(m, 'Noise'));
    w.step();
    expect(w.resourceList().find(([t]) => t.name === 'Sfx')?.[1]).toEqual({ id: 1 });
  });

  it('saves and loads values', async () => {
    const m = await load(`
resource Best { int score; }
system Keep(Best& b) {
    b.score = load("t-best", 3) + 1;
    save("t-best", b.score);
}
`);
    const w = new World();
    w.addSystem(sys(m, 'Keep'));
    w.step();
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({ score: 5 });
  });

  it('translates text with tr()', async () => {
    const m = await load(`
resource Label { string text; }
system Show(Label& l) { l.text = tr("Coins {0} of {1}", 3, "ten"); }
`);
    const w = new World();
    w.resource(Strings).tables = { ja: { 'Coins {0} of {1}': '{1}枚中{0}枚' } };
    w.resource(Strings).lang = 'ja';
    w.addSystem(sys(m, 'Show'));
    w.step();
    expect(w.resourceList().find(([t]) => t.name === 'Label')?.[1]).toEqual({ text: 'ten枚中3枚' });
    expect(err('void f() { string s = tr("x {0}", vec2(1, 2)); }')).toContain(
      'tr() fills {0}, {1}... with numbers, strings or bools, got vec2',
    );
  });

  it('drives eased motion from a Timer', async () => {
    const m = await load(`
system Slide(Transform2D& t, Timer timer) {
    t.position.x = lerp(0, 10, ease("out", timer.time / timer.duration));
}
`);
    const w = new World();
    const e = w.spawn();
    w.add(e, Transform2D);
    w.add(e, Timer, { duration: 1 });
    w.addSystem(Timers, sys(m, 'Slide'));
    for (let i = 0; i < 30; i++) w.step();
    expect(w.get(e, Transform2D)?.position.x).toBeCloseTo(7.5);
  });

  it('runs vector math without allocating new vectors', async () => {
    const m = await load(`
component Vel { vec2 v = vec2(3, 4); float k = 2; }
resource Stats { float len; int n; }
system Move(Transform2D& t, Vel vel, Stats& s) {
    t.position += vel.v * dt * 60;
    vec2 d = normalize(vel.v) * vel.k;
    t.position = t.position + d - vec2(d.x, d.y);
    s.len = len(vel.v);
    s.n++;
    t.rotation = dot(vel.v, normalize(vel.v)) + int(7 / 2);
}
`);
    const w = new World();
    const e = w.spawn();
    w.add(e, Transform2D);
    w.add(e, comp(m, 'Vel'));
    w.addSystem(sys(m, 'Move'));
    w.step();
    const pos = w.get(e, Transform2D)?.position ?? vec2();
    expect([pos.x, pos.y].map((x) => x.toFixed(9))).toEqual(['3.000000000', '4.000000000']);
    expect(w.get(e, Transform2D)?.rotation).toBeCloseTo(8);
    expect(w.resourceList().map(([t, v]) => [t.name, v])).toEqual([['Stats', { len: 5, n: 1 }]]);
  });

  it('compiles range-for queries to plain loops: nesting, break, return, destroy', async () => {
    const src = `
component H { int v; }
resource Out { int pairs; int found; int left; }
int firstAbove(int min) {
    for (H h : query) { if (h.v > min) return h.v; }
    return -1;
}
system S(Out& o) {
    for (H a : query) for (H b : query) o.pairs++;
    for (Entity e, H h : query) { if (h.v == 2) break; destroy(e); }
    o.found = firstAbove(2);
    for (H h : query) o.left++;
}
`;
    const m = await load(src);
    const w = new World();
    for (const v of [1, 2, 3, 4]) w.add(w.spawn(), comp(m, 'H'), { v });
    w.addSystem(sys(m, 'S'));
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({ pairs: 16, found: 3, left: 3 });
    expect(compile(src, 'q.tess').code).not.toContain('$w.each(');
  });

  it('handles quaternions, colors, functions, consts and queries', async () => {
    const m = await load(`
const vec3 UP = vec3(0, 1, 0);
component Tint { color c = color("#ff0000"); quat q = euler(0, 1.5707963267948966, 0); }
resource Out { vec3 fwd; float r; int count; float l; }
vec3 turn(quat q, vec3 v) { return q * v; }
float twice(float x) { return x * 2; }
system Q(Tint t, Out& o) {
    o.fwd = turn(t.q, vec3(0, 0, -1));
    o.r = t.c.r + lerp(0, 10, 0.5) + twice(1);
    quat q2 = t.q * axisAngle(UP, 0);
    o.l = len(cross(vec3(1, 0, 0), vec3(0, 1, 0))) + dist(vec3(0, 0, 0), q2 * vec3(1, 0, 0));
    int count = 0;
    for (Entity e, Tint other : query) { if (e == none) continue; count++; }
    for (int i = 0; i < 3; i++) { if (i == 1) continue; count += 10; }
    while (count > 100) { count--; }
    o.count = count > 0 ? count : -count;
}
`);
    const w = new World();
    w.add(w.spawn(), comp(m, 'Tint'));
    w.add(w.spawn(), comp(m, 'Tint'));
    w.addSystem(sys(m, 'Q'));
    w.step();
    const out = w.resourceList()[0]?.[1] as {
      fwd: { x: number };
      r: number;
      count: number;
      l: number;
    };
    expect(out.fwd.x).toBeCloseTo(-1);
    expect(out.r).toBeCloseTo(8);
    expect(out.count).toBe(22);
    expect(out.l).toBeCloseTo(2);
  });

  it('scales color rgb and keeps alpha', async () => {
    const m = await load(`
resource Out { color a; color b; color c; color d; }
system S(Out& o) {
    o.a = color(1, 1, 1, 0.5) * 0.8;
    o.b = 0.5 * color(1, 1, 1, 1) + color(0.1, 0.1, 0.1, 0.2);
    o.c = color(1, 1, 1, 1) / 2;
    o.d = color(1, 1, 1, 1);
    o.d *= 0.25;
    o.d -= color(0.25, 0, 0, 0.5);
}
`);
    const w = new World();
    w.addSystem(sys(m, 'S'));
    w.step();
    const o = w.resourceList()[0]?.[1] as Record<string, { r: number; a: number }>;
    expect(o.a?.r).toBeCloseTo(0.8);
    expect(o.a?.a).toBe(0.5);
    expect(o.b?.r).toBeCloseTo(0.6);
    expect(o.b?.a).toBe(1);
    expect(o.c).toMatchObject({ r: 0.5, a: 1 });
    expect(o.d).toMatchObject({ r: 0, a: 1 });
  });

  it('reads raycast hits and loops over overlaps', async () => {
    const m = await load(`
resource Probe { vec2 point; vec2 normal; float distance; Entity hit; int near; }
system Look(Probe& p) {
    RayHit2D h = raycast(vec2(0, 5), vec2(0, -1), 20);
    p.point = h.point;
    p.normal = h.normal;
    p.distance = h.distance;
    p.hit = h.entity;
    if (raycast(vec2(0, 5), vec2(0, 1), 20).entity == none) p.near = -1;
    for (Entity o : overlap("sphere", vec2(1, 1), vec2(0, 0))) if (o == p.hit) p.near += 10;
}
`);
    const w = new World();
    const ground = w.spawn();
    w.add(ground, Transform2D);
    w.add(ground, Collider, { size: vec3(4, 1, 1) });
    await addPhysics(w, { dimension: '2d' });
    w.addSystem(sys(m, 'Look'));
    w.step();
    w.step();
    const p = w.resourceList().find(([t]) => t.name === 'Probe')?.[1] as Record<string, unknown>;
    expect(p).toMatchObject({ point: { x: 0, y: 0.5 }, normal: { x: 0, y: 1 }, hit: ground });
    expect(p.distance).toBeCloseTo(4.5);
    expect(p.near).toBe(9);
  });

  it('reads collision normals and collider layers', () => {
    const src = `system S(Entity e, Collider& c) {
    c.layer = "player"; c.mask = "default enemy";
    for (Collision h : events<Collision>()) if (h.normal.y > 0.5) c.mask = "";
}`;
    expect(err(src)).toBe('compiled');
  });

  it('lists contacts and filters queries by layer', async () => {
    const m = await load(`
resource Seen { Entity other; float ny; int ghosts; }
system Watch(Seen& s) {
    for (Entity e, Collider k : query) for (Contact c : contacts(e)) if (c.started && c.normal.y > 0.5) { s.other = c.other; s.ny = c.normal.y; }
    if (raycast(vec2(0, 5), vec2(0, -1), 20, none, "ghost").entity == none) s.ghosts = -1;
    for (Entity o : overlap("box", vec2(9, 9), vec2(0, 0), "ghost")) s.ghosts += 10;
}
`);
    const w = new World();
    const ground = w.spawn();
    w.add(ground, Transform2D);
    w.add(ground, Collider, { size: vec3(4, 1, 1) });
    const box = w.spawn();
    w.add(box, Transform2D, { position: vec2(0, 1.5) });
    w.add(box, RigidBody);
    w.add(box, Collider);
    const ghost = w.spawn(); // declares the layer, out of the queries' reach
    w.add(ghost, Transform2D, { position: vec2(100, 100) });
    w.add(ghost, Collider, { layer: 'ghost' });
    await addPhysics(w, { dimension: '2d' });
    w.addSystem(sys(m, 'Watch'));
    for (let i = 0; i < 60; i++) w.step();
    const s = w.resourceList().find(([t]) => t.name === 'Seen')?.[1] as Record<string, unknown>;
    expect(s).toMatchObject({ other: ground, ghosts: -1 });
    expect(s.ny).toBeCloseTo(1);
  });

  it('prints vectors in strings and rejects whole components', async () => {
    const m = await load(`
resource Out { string s; }
system S(Out& o) {
    o.s = "p " + vec2(1, 2);
    o.s += vec3(0.5, 0, -1);
}
`);
    const w = new World();
    w.addSystem(sys(m, 'S'));
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({ s: 'p (1, 2)(0.5, 0, -1)' });
    expect(err('component H { float v; }\nsystem S(H h) { string s = "v " + h; }')).toContain(
      'game.tess:2:35: cannot add H to a string: add one of its fields, e.g. h.v',
    );
  });

  it('types ternaries and clamp by both sides and truncates floats stored in ints', async () => {
    const m = await load(`
component C { int v = 2.5; }
resource Out { float r; float c; int n; int h; Entity e; }
int half(int x) { return x / 2.0; }
void setN(Out& o, int v) { o.n = v; }
system S(Out& o) {
    bool b = true;
    o.r = (b ? 1 : 0.5) / 2;
    o.c = clamp(3, 0, 2.5) / 2;
    setN(o, 2.5);
    o.h = half(3);
    o.e = o.e == none ? none : o.e;
}
`);
    const w = new World();
    w.addSystem(sys(m, 'S'));
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({ r: 0.5, c: 1.25, n: 2, h: 1, e: 0 });
    expect(comp(m, 'C').create()).toEqual({ v: 2 });
  });

  it('writes a field of a vector reached through get<T>(e)', async () => {
    const m = await load(`
system S(Entity e, Transform2D t) {
    get<Transform2D>(e).position.x = 3;
    get<Transform2D>(e).position.y += 2;
}
`);
    const w = new World();
    const e = w.spawn();
    w.add(e, Transform2D);
    w.addSystem(sys(m, 'S'));
    w.step();
    expect(w.get(e, Transform2D)?.position).toEqual({ x: 3, y: 2 });
  });

  it('types every field of the engine components', async () => {
    // Arrays have no Tess type.
    const untyped = ['Tilemap.tiles', 'SpriteAnimation.frames', 'SpriteAnimation.clips'];
    for (const [name, info] of Object.entries(ENGINE)) {
      if (info.kind !== 'component' && info.kind !== 'resource') continue;
      const mod = (await import(/* @vite-ignore */ info.module as string)) as Record<
        string,
        ComponentType<object>
      >;
      const keys = Object.keys(mod[name]?.create() ?? {});
      expect([...info.fields.keys()].sort(), name).toEqual(
        keys.filter((k) => !untyped.includes(`${name}.${k}`)).sort(),
      );
    }
  });

  it('emits events, spawns nothing without a scene, and reports runtime errors at the .tess line', async () => {
    const m = await load(`component Coin { int value = 1; }
event Picked { Entity who; vec2 at; }
resource Log { int picked; }
system Pick(Entity e, Coin c) {
    emit(Picked { who = e, at = vec2(1, 2) });
}
system Count(Log& log) {
    for (Picked p : events<Picked>()) { log.picked += 1; }
}
system Crash(Entity e, Coin c) {
    float v = get<Transform3D>(e).position.x;
}
`);
    const w = new World();
    const e = w.spawn('Gold');
    w.add(e, comp(m, 'Coin'));
    w.addSystem(sys(m, 'Pick'), sys(m, 'Count'));
    w.step();
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({ picked: 1 });
    w.addSystem(sys(m, 'Crash'));
    expect(() => w.step()).toThrow(
      /t\d+\.tess:11: get<Transform3D>\(e\): entity #1 Gold has no Transform3D; check has<Transform3D>\(e\) first/,
    );
    expect(Transform3D.name).toBe('Transform3D');
  });
});

describe('names, casts and value conveniences', () => {
  it('runs user names that match engine imports, and && || on numbers give bools', async () => {
    const m = await load(`
resource R { float e; bool b; }
component C { float v; }
float mut(float x) { return x * 2; }
system S(C& c, R& r) {
    float ease = ease("linear", 0.5);
    int n = 2;
    r.e = mut(ease);
    r.b = n && true;
}
`);
    const w = new World();
    w.add(w.spawn(), comp(m, 'C'));
    w.addSystem(sys(m, 'S'));
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({ e: 1, b: true });
  });

  it('converts vector sizes and multiplies vectors component-wise', async () => {
    const m = await load(`
resource R { vec3 a; vec2 b; vec2 c; }
system S(R& r) {
    vec2 v = vec2(1, 2);
    r.a = vec3(v, 3);
    r.b = vec2(r.a) * vec2(2, -1);
    r.c = vec2(6, 6);
    r.c /= vec2(2, 3);
}
`);
    const w = new World();
    w.addSystem(sys(m, 'S'));
    w.step();
    expect(w.resourceList()[0]?.[1]).toEqual({
      a: { x: 1, y: 2, z: 3 },
      b: { x: 2, y: -2 },
      c: { x: 3, y: 2 },
    });
  });
});

describe('using', () => {
  const files: Record<string, string> = {
    'lib.tess':
      'const float K = 2;\ncomponent Hp { float v = 10; }\nevent Hit { Entity t; }\nfloat twice(float x) { return x * K; }',
    'a.tess': 'using "./b.tess";',
    'b.tess': 'using "./game.tess";',
    'dup.tess': 'component Hp { float v; }',
  };
  const read = (f: string) => {
    const src = files[f];
    if (src === undefined) throw new Error('ENOENT');
    return src;
  };
  const err = (src: string) => {
    try {
      compile(src, 'game.tess', read);
    } catch (e) {
      return (e as Error).message;
    }
    return 'compiled';
  };

  it.each([
    ['using "./lib.tess";\nsystem S(Hp& h) { h.v = twice(h.v) + K; }', 'compiled'],
    ['using "./nope.tess";', 'game.tess:1:1: cannot read nope.tess'],
    ['using "./lib.ts";', '`using` takes a .tess file'],
    ['using "./a.tess";', 'circular using: game.tess -> a.tess -> b.tess -> game.tess'],
    ['using "./game.tess";', 'a file cannot use itself'],
    [
      'using "./lib.tess";\nusing "./dup.tess";',
      '"Hp" is defined in both ./lib.tess and ./dup.tess',
    ],
    ['using "./lib.tess";\ncomponent Hp { float v; }', '"Hp" is already defined in ./lib.tess'],
    ['using namespace std;', 'Tess `using` takes a file: using "./other.tess";'],
  ])('%s', (src, msg) => {
    expect(err(src)).toContain(msg);
  });

  it('shares components, events, functions and constants across files', async () => {
    writeFileSync(
      join(dir, 'shared.tess'),
      'const float K = 3;\ncomponent Hp { float v = 10; }\nevent Hit { Entity t; float dmg = 1; }\nfloat hurt(float v, float d) { return v - d * K; }\n',
    );
    const m = await load(`
using "./shared.tess";
system Fire(Entity e, Hp h) { emit(Hit { t = e, dmg = 2 }); }
system Apply(Hp& h) { for (Hit x : events<Hit>()) h.v = hurt(h.v, x.dmg); }
`);
    expect(m.Hp, 'used declarations are re-exported for the scene').toBeDefined();
    const w = new World();
    w.add(w.spawn(), comp(m, 'Hp'));
    w.addSystem(sys(m, 'Fire'));
    w.addSystem(sys(m, 'Apply'));
    w.step();
    w.step();
    expect(w.components(1).find(([t]) => t.name === 'Hp')?.[1]).toEqual({ v: 4 });
  });

  it("reports a runtime error inside a used file's function at that file's line", async () => {
    writeFileSync(
      join(dir, 'lib2.tess'),
      'float px(Entity e) {\n    return get<Transform2D>(e).position.x;\n}\n',
    );
    const m = await load(`
using "./lib2.tess";
component C { float v; }
system S(Entity e, C& c) { c.v = px(e); }
`);
    const w = new World();
    w.add(w.spawn(), comp(m, 'C'));
    w.addSystem(sys(m, 'S'));
    expect(() => w.step()).toThrow(/lib2\.tess:2: get<Transform2D>/);
  });
});
