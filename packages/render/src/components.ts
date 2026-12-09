import { color, component, mut, system, vec2, vec3 } from '@tessera/core';

/**
 * Primitive 3D shape sized in meters (sphere/capsule/cylinder/cone/ico use size.x as diameter;
 * cone and ico are faceted low-poly shapes),
 * or a glTF `model` URL (size then scales the model; color/roughness/metalness are ignored).
 * `emissive` makes it glow in its own color (0 = off; pairs with `Camera3D.bloom`).
 */
export const Mesh = component('Mesh', () => ({
  shape: 'box' as 'box' | 'sphere' | 'plane' | 'capsule' | 'cylinder' | 'cone' | 'ico',
  size: vec3(1, 1, 1),
  color: color(),
  roughness: 0.8,
  metalness: 0,
  emissive: 0,
  model: '',
}));

/** Lights shine along the entity's forward (-Z) when directional. */
export const Light = component('Light', () => ({
  kind: 'directional' as 'directional' | 'point' | 'ambient',
  color: color(),
  intensity: 1,
}));

/** `fog`: distance in meters where the scene fades into `background` (0 = off); `bloom`: glow strength (0 = off). */
export const Camera3D = component('Camera3D', () => ({
  fov: 60,
  near: 0.1,
  far: 1000,
  background: color.hex('#1b1d26'),
  fog: 0,
  bloom: 0,
}));

/**
 * Orthographic camera; `height` is the visible world height in meters. If `width` > 0, the view
 * also always shows at least `width` meters across (zooms out on narrow screens).
 */
export const Camera2D = component('Camera2D', () => ({ height: 10, width: 0 }));

/**
 * 2D sprite. With `image`, its size is the frame size in pixels / pixelsPerUnit;
 * without, it draws a `size` quad tinted by `color`. Higher `layer` draws on top.
 * `align` picks which edge sits at the position (`left` keeps a bar's left edge fixed while
 * its scale.x changes). `screen: true` draws it in the HUD like screen Text.
 */
export const Sprite = component('Sprite', () => ({
  image: '',
  size: vec2(1, 1),
  color: color(),
  pixelsPerUnit: 100,
  layer: 0,
  columns: 1,
  rows: 1,
  frame: 0,
  flipX: false,
  align: 'center' as 'left' | 'center' | 'right',
  screen: false,
}));

/**
 * Text, `size` = line height. In the world it uses Transform2D or Transform3D (facing +Z).
 * `screen: true` draws it over everything: Transform2D position in [-1, 1] (y up, corners at
 * ±1), size in tenths of the screen height. Lines split on `\n`. `billboard: true` makes
 * 3D world text face the camera.
 */
export const Text = component('Text', () => ({
  text: '',
  size: 0.5,
  color: color(),
  align: 'center' as 'left' | 'center' | 'right',
  layer: 0,
  screen: false,
  billboard: false,
}));

/**
 * Plays spritesheet frames (indices, row-major from top-left) at `fps`. With `clips`
 * (name -> frames), setting `clip` plays that clip from its start. `done` turns true when a
 * non-looping clip has shown its last frame.
 */
export const SpriteAnimation = component('SpriteAnimation', () => ({
  frames: [0] as number[],
  fps: 10,
  loop: true,
  time: 0,
  clips: {} as Record<string, number[]>,
  clip: '',
  done: false,
}));

export const SpriteAnimate = system(
  'SpriteAnimate',
  [mut(Sprite), mut(SpriteAnimation)],
  (w, _e, sprite, anim) => {
    if (anim.clip) {
      const frames = anim.clips[anim.clip];
      if (!frames) {
        const names = Object.keys(anim.clips).join(', ');
        throw new Error(`SpriteAnimation: no clip "${anim.clip}" (clips: ${names})`);
      }
      // `frames` holds the playing clip, so a new clip restarts from its first frame.
      if (anim.frames !== frames) {
        anim.frames = frames;
        anim.time = 0;
      }
    }
    anim.time += w.dt;
    const n = anim.frames.length;
    const i = Math.floor(anim.time * anim.fps);
    anim.done = !anim.loop && i >= n;
    sprite.frame = anim.frames[anim.loop ? i % n : Math.min(i, n - 1)] ?? 0;
  },
);

/**
 * Plays an animation clip of the entity's glTF `Mesh.model` ('' = its first clip), posed from
 * `time` (advanced by the simulation, so it stays deterministic and inspectable).
 */
export const Animator = component('Animator', () => ({
  clip: '',
  speed: 1,
  loop: true,
  time: 0,
}));

export const Animate = system('Animate', [mut(Animator)], (w, _e, a) => {
  a.time += w.dt * a.speed;
});
