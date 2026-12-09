# Tess language

C++-flavored gameplay code compiled to TypeScript. A `.tess` file declares components, resources,
events and systems; a YAML scene (entities, assets) lists it in `scripts:` and orders its systems.

## Declarations

```cpp
const float GRAVITY = -9.81;

component Health { float value = 100; }
component Enemy { float speed = 2; int hp = 2; vec3 home; }
resource Score { int coins; bool won; }
event Hit { Entity target; float damage = 1; }
```

Fields default to `0`, `false`, `""`, zero vectors, identity `quat`, white `color`, `none`.

## Files

```cpp
using "./enemy.tess";   // path relative to this file
```

`using` makes another file's declarations visible here (not the files it uses in turn). The scene
lists only the entry file in `scripts:`; used files load with it (their systems can go in `systems:`).
A name defined in two files is an error; two files cannot use each other (move shared code to a third).

## Types

`float`, `int` (division and float-to-int truncate), `bool`, `string`, `Entity` (`none` = no entity),
value types `vec2`, `vec3`, `quat`, `color`, and declared component/resource/event names.
`auto` infers a local's type; `const float K = 2;` also declares a read-only local. Value types are copied on assignment, never allocated.

## Systems

```cpp
system Movement(Transform3D& t, Velocity v) {
    t.position += v.linear * dt;
}
system Death(Entity e, Health h) {
    if (h.value <= 0) destroy(e);
}
system Spawn(Spawner& s) { ... }
```

- With component parameters, the body runs once per entity having all of them; without, once per frame.
- `Entity e` (optional, any position) is the current entity. Resource parameters give the singleton.
- `T&` grants write access; `T` is read-only (writing it is a compile error).

## Functions and statements

```cpp
float speedOf(Enemy en) { return en.speed * 2; }
void respawn(Entity e, Score& score) { get<Transform2D>(e).position = vec2(0, 1); score.deaths++; }
```

Parameters are read-only; component and resource parameters may be `T&` (passed by reference).
Names cannot be built-ins or JS reserved words (`in`, `new`, `Math`...). Recursive functions cannot use value types.

`if/else`, `while`, `for (init; cond; step)`, `break`, `continue`, `return` (also in range-for), `? :`,
`+ - * / %` (`+` with a string concatenates: `"Coins " + n`; vectors print as `(x, y)`), `== != < <= > >=`, `&& || !`, `= += -= *= /= %=`, `++ --`. Comments `//` and `/* */`.
Conditions and `! && ||` take bool, numbers or Entity (non-zero / not `none` = true).

Value-type math: `v + w`, `v - w`, `v * w`, `v / w` (per component), `v * s`, `s * v`, `v / s`, `-v`, `q * q` (combine),
`q * v` (rotate); on a `color` these keep alpha (`c * 0.8` darkens). Fields `.x .y .z .w`, `.r .g .b .a`.

## Built-ins

| Area | Built-ins |
| --- | --- |
| Time | `dt`, `time`, `frame` |
| Math | `abs min max clamp floor ceil round sqrt pow sin cos tan atan2 PI`, `int(x)` `float(x)`, `lerp(a, b, t)` (floats or vectors), `ease("out", t)` (linear in out inOut outBack outBounce) |
| Vectors | `vec2(x, y)`, `vec3(x, y, z)`, `vec3(v2, z)`, `vec2(v3)`, `len(v)`, `dist(a, b)`, `dot(a, b)`, `cross(a, b)`, `normalize(v)` |
| Rotation | `quat(x, y, z, w)`, `euler(x, y, z)` (radians), `axisAngle(axis, angle)` |
| Color | `color(r, g, b, a = 1)`, `color("#ff8800")` or `"#ff880080"` (alpha) |
| Random (seeded) | `random()` in [0,1), `random(min, max)`, `randomInt(min, max)` inclusive |
| Entities | `spawn("Prefab", Comp { field = v, ... }, ...)` returns Entity (prefab: any string), `destroy(e)`, `alive(e)`, `has<T>(e)`, `get<T>(e)` (writable; error if missing), `add<T>(e)`, `remove<T>(e)` |
| Queries | `for (Entity o, Enemy en, Transform3D t : query) { ... }` |
| Events | `for (Collision c : events<Collision>()) { ... }` (last frame's), `for (Contact c : contacts(e)) { ... }` (e's collisions: `other`, `started`, `sensor`, `normal` = other's normal toward e), `emit(Hit { target = e })` |
| Input | `down("jump")`, `pressed("jump")`, `released("jump")`, `axis("move")` (vec2, y up), `mouse()` (pointer in the 2D world, vec2), `mouseRay()` (3D: `Ray {origin, dir}` from the camera through the pointer) |
| Physics | `raycast(origin, dir, maxDist, exclude = none, mask = "")` returns `RayHit {entity, point, normal, distance}` (`entity == none`: no hit; vec2 in 2D), `for (Entity o : overlap("box", size, position, mask = "")) { ... }` (Collider shapes, sensors included); `mask`: layer names to hit |
| Terrain | `terrainHeight(x, z)`, `terrainNormal(x, z)` (vec3) of the Terrain surface as drawn, tracks included (0 and up outside any Terrain); `terrainTrack(from, to, width, depth)` presses a track (vec3, y ignored) with lips of pushed-aside snow, mud or sand: call it each step with the previous and current position |
| Audio | `play("hit.wav", volume = 1, pitch = 1)` or `play("hit.wav", position, volume, pitch)` (3D, heard from the camera) return an int id for `stop(id)`; `music("theme.ogg")` (`""` stops), `volume("music", 0.5)` (buses master, music, sfx) |
| Scenes | `loadScene("level2.yaml", Score, ...)` at the end of the frame: everything is replaced except the listed resources (path relative to the current scene; list it under `scenes:`) |
| Save | `save("best", score.best)`, `load("best", 0)` (type of the default; kept across runs in browsers) |
| Text | `tr("Coins {0}", score.coins)`: text in the player's language (scene `strings:`), `{0}`, `{1}`... = the arguments |
| Debug | `log(a, b, ...)` |

Engine components: `Transform2D {position, rotation, scale}`,
`Transform3D {position, rotation, scale}`, `Parent {entity}` (transform relative to it), `Timer {duration, time, repeat, destroy, done}`, `RigidBody {type, vec3 velocity, vec3 angularVelocity,
gravityScale, linearDamping, lockRotation}` (vec3 in 2D too: `vec3(v, 0)`), `Collider {shape, vec3 size, sensor, friction,
restitution, density, layer, mask}`, `Sprite` (`screen: true` + `align: "left"` + scale.x = HUD bar), `SpriteAnimation {fps, loop, time, clip, done}` (`clip`: play a YAML `clips` entry from its start; `done`: one-shot ended), `Text {text, size, color, align, layer, screen, billboard}`, `Tilemap`, `Terrain`, `Particles` (set `burst` to emit; `layer` like Sprite), `Mesh`, `Animator {clip, speed, loop, time}` (glTF clip of Mesh.model), `Light`, `Camera2D {height, width}`, `Camera3D`.
Engine event: `Collision {Entity a; Entity b; bool started; bool sensor; vec3 normal;}` (b's normal toward a).

Conventions: Y up, meters, radians, 3D forward is -Z.

## Not in Tess (compile errors with the fix)

| Written | Use instead |
| --- | --- |
| `#include`, headers, `using namespace` | `using "./other.tess";` |
| `a->b`, `T*`, `&x` | `a.b`; `T&` only on component/resource parameters; `Entity` to refer to entities |
| `std::` | built-ins (`std::min` → `min`, `std::cout` → `log`) |
| `new`, `delete`, `nullptr` | `spawn`, `destroy`, `none` |
| `class`, `struct` | `component`, `resource`, `event` |
| `::` | `.` |
| `switch`, `do ... while`, `enum` | `if / else if`, `while`, `const int IDLE = 0;` |

## Errors

Compile errors point to `file.tess:line:col`, runtime errors to `file.tess:line` (the innermost function's file).
