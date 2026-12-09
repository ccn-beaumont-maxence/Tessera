import { type Game, World } from '@tessera/core';
import { point, press, release, setCanvas } from '@tessera/input';
import { Renderer } from './renderer';

export interface StartOptions {
  canvas: HTMLCanvasElement;
  seed?: number;
  /** Simulate exactly this many steps, then stay paused (screenshots, tests, tess mcp). */
  frames?: number;
}

export interface Running {
  world: World;
  renderer: Renderer;
  /** Resolves after the first frame is drawn with all textures loaded. */
  ready: Promise<void>;
  /** While paused the simulation only advances through `step`. */
  paused: boolean;
  /** Advances exactly `n` fixed steps and redraws (works while paused). */
  step(n?: number): void;
  stop(): void;
  /** Holds / lets go of an action or button in this game's input (tess mcp, devtools). */
  press(name: string): void;
  release(name: string): void;
  /** Moves the pointer, in normalized device coordinates (see `point`). */
  point(x: number, y: number): void;
}

const MAX_STEPS_PER_FRAME = 5;

/** Runs `game` at a fixed 60 Hz step with interpolated rendering. */
export async function start(game: Game, options: StartOptions): Promise<Running> {
  const world = new World({ seed: options.seed ?? 1 });
  await game.setup(world);
  const renderer = new Renderer(world, options.canvas, game.dimension);
  let raf = 0;
  let stopped = false;
  const running: Running = {
    world,
    renderer,
    ready: Promise.resolve(),
    paused: options.frames !== undefined,
    step(n = 1) {
      for (let i = 0; i < n; i++) {
        renderer.capture();
        world.step();
      }
      renderer.render();
    },
    stop: () => {
      stopped = true;
      cancelAnimationFrame(raf);
      renderer.dispose();
    },
    // ponytail: same module instance as the game's, so the same Input resource token.
    press: (name) => press(world, name),
    release: (name) => release(world, name),
    point: (x, y) => point(world, x, y),
  };
  // Touch drags drive the game, not page scroll or zoom.
  options.canvas.style.touchAction = 'none';
  setCanvas(world, options.canvas);
  for (let i = 0; i < (options.frames ?? 0); i++) world.step();

  let last = performance.now();
  let acc = 0;
  const tick = (now: number) => {
    acc += (now - last) / 1000;
    last = now;
    let steps = 0;
    if (running.paused) acc = 0;
    try {
      while (acc >= world.dt && steps < MAX_STEPS_PER_FRAME) {
        renderer.capture();
        world.step();
        acc -= world.dt;
        steps++;
      }
    } catch (err) {
      // Pause on the failing frame so the state can be inspected (tess mcp, devtools).
      running.paused = true;
      console.error(err);
    }
    // Drop backlog after a stall instead of spiralling.
    if (steps === MAX_STEPS_PER_FRAME) acc = 0;
    // Paused: `step` already moved past the last capture, so draw the current state.
    renderer.render(running.paused ? 1 : acc / world.dt);
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  renderer.render();
  running.ready = renderer.ready().then(() => {
    if (!stopped) renderer.render();
  });
  return running;
}
