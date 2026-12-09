import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type Game, World } from '@tessera/core';
import { dump, runFrames } from '@tessera/headless';
import { press, release } from '@tessera/input';
import { ASSET, sceneGame } from '@tessera/scene';
import { chromium } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { disableDefaultColors, startVitest } from 'vitest/node';
import { buildGame } from './build';
import { plugins } from './vite';

const USAGE = `usage:
  tess run <entry> [options]   simulate headless (entry: scene.yaml or main.ts)
    --frames N         fixed 60 Hz steps to run (default 0)
    --seed S           world RNG seed (default 1)
    --press A@F[-T]    hold action or key A from frame F until frame T (default F+1),
                       repeatable: --press move.right@0-60 --press jump@30
    --dump             print the final state, one line per entity, default fields omitted
    --filter TEXT      print only entity lines containing TEXT (implies --dump)
    --screenshot PNG   also render the final frame in headless Chromium
  tess dev <entry|dir> [--port P (default 5173)]
  tess build <entry> [--out DIR (default dist)]
  tess test [filters...]   run Vitest once (.tess supported)`;

/** Imports a module inside the CLI's module graph, so games share engine module instances. */
export type Importer = (path: string) => Promise<Record<string, unknown>>;
let importer: Importer = (path) => import(/* @vite-ignore */ path);

export async function main(argv: string[], load?: Importer): Promise<number> {
  if (load) importer = load;
  const [command, ...rest] = argv;
  if (
    command === undefined ||
    command === 'help' ||
    argv.some((a) => a === '--help' || a === '-h')
  ) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (command === 'run') return await run(rest);
    if (command === 'dev') return await dev(rest);
    if (command === 'build') return await buildCommand(rest);
    if (command === 'test') return await test(rest);
    console.error(`tess: unknown command "${command}"\n${USAGE}`);
    return 1;
  } catch (err) {
    console.error(`tess: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function run(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      frames: { type: 'string', default: '0' },
      seed: { type: 'string', default: '1' },
      press: { type: 'string', multiple: true, default: [] },
      dump: { type: 'boolean', default: false },
      filter: { type: 'string' },
      screenshot: { type: 'string' },
    },
  });
  const entry = positionals[0];
  if (!entry) throw new Error(`missing <entry>\n${USAGE}`);
  const frames = toInt(values.frames, 'frames');
  const seed = toInt(values.seed, 'seed');
  const ops = timeline(values.press, frames);
  const path = resolve(entry);
  // Load and runtime errors fail here in one file:line message, before any browser starts.
  const world = await loadWorld(path, seed);
  play(world, ops);

  if (values.screenshot) {
    const out = resolve(values.screenshot);
    await screenshot(path, frames, seed, out, values.press);
    console.log(`screenshot: ${out}`);
  }
  const dumped = values.dump || values.filter !== undefined;
  if (dumped) console.log(dump(world, values.filter));
  else if (!values.screenshot) console.log(`ran ${frames} frames`);
  return 0;
}

/** Input timeline step: hold or let go of an action/key, or run N frames. */
type Op = readonly ['press' | 'release', string] | readonly ['step', number];

/** `jump@30` holds jump during frame 30; `move.left@0-60` during frames 0..59. */
function timeline(presses: string[], frames: number): Op[] {
  const events: [number, Op][] = [];
  for (const p of presses) {
    const m = /^(.+)@(\d+)(?:-(\d+))?$/.exec(p);
    if (!m) {
      throw new Error(
        `--press "${p}": expected <action|key>@<from>[-<to>], e.g. jump@30 or move.left@0-60`,
      );
    }
    const [, name = '', from, to] = m;
    const start = Number(from);
    const end = to === undefined ? start + 1 : Number(to);
    if (end <= start) throw new Error(`--press "${p}": <to> must be greater than <from>`);
    events.push([start, ['press', name]], [end, ['release', name]]);
  }
  // At one frame, releases go first so `move@0-30 --press move@30-60` keeps holding.
  events.sort(
    (a, b) => a[0] - b[0] || (a[1][0] === 'release' ? -1 : 0) - (b[1][0] === 'release' ? -1 : 0),
  );
  const ops: Op[] = [];
  // Overlapping ranges on one name: press on the first hold, release when the last one ends.
  const holds = new Map<string, number>();
  let at = 0;
  for (const [frame, op] of events) {
    if (frame >= frames) break;
    const name = op[1] as string;
    const n = holds.get(name) ?? 0;
    holds.set(name, n + (op[0] === 'press' ? 1 : -1));
    if (op[0] === 'press' ? n > 0 : n > 1) continue;
    if (frame > at) ops.push(['step', frame - at]);
    at = frame;
    ops.push(op);
  }
  if (frames > at) ops.push(['step', frames - at]);
  return ops;
}

function play(world: World, ops: Op[]): void {
  for (const op of ops) {
    if (op[0] === 'step') runFrames(world, op[1]);
    else (op[0] === 'press' ? press : release)(world, op[1]);
  }
}

function toInt(v: string, name: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0)
    throw new Error(`--${name} must be a non-negative integer, got "${v}"`);
  return n;
}

const isScene = (path: string) => /\.ya?ml$/.test(path);

/**
 * Loads a game module (`export default { dimension, setup }`) or a YAML scene.
 * `read` returns a scene file's text (default: the file on disk).
 */
export async function loadGame(
  path: string,
  read = (p: string) => readFileSync(p, 'utf8'),
): Promise<Game> {
  if (!existsSync(path)) throw new Error(`${path}: file not found`);
  if (isScene(path)) {
    return sceneGame(path, {
      read: async (p) => read(p),
      load: importer,
      url: (p) => relative(process.cwd(), p),
      exists: existsSync,
    });
  }
  const game = (await importer(path)).default as Partial<Game> | undefined;
  if (
    !game ||
    typeof game.setup !== 'function' ||
    (game.dimension !== '2d' && game.dimension !== '3d')
  ) {
    throw new Error(`${path}: must \`export default { dimension: '2d' | '3d', setup(world) {} }\``);
  }
  return game as Game;
}

/** A new World with the game at `path` set up: the start of a headless test or `tess run`. */
export async function loadWorld(
  path: string,
  seed = 1,
  read?: (p: string) => string,
): Promise<World> {
  const world = new World({ seed });
  await (await loadGame(path, read)).setup(world);
  return world;
}

const PAGE = (
  render: string,
  scene: string,
) => `<!doctype html><html><head><meta charset="utf-8"><title>Tessera</title></head>
<body style="margin:0;overflow:hidden;background:#1b1d26">
<canvas id="c" style="width:100vw;height:100vh;display:block"></canvas>
<script type="module">
const q = new URLSearchParams(location.search);
try {
  const { start } = await import('/@fs${render}');
  const entry = q.get('entry');
  const yaml = /.ya?ml$/.test(entry);
  const scene = yaml ? await import('/@fs${scene}') : null;
  const game = yaml ? await scene.sceneGame(entry, scene.browserIO) : (await import('/@fs' + entry)).default;
  const frames = q.has('frames') ? Number(q.get('frames')) : undefined;
  window.tess = await start(game, { canvas: document.getElementById('c'), frames, seed: Number(q.get('seed') ?? 1) });
  if (yaml && frames === undefined) scene.watch(window.tess.world, entry);
  await window.tess.ready;
  window.__tess = 'done';
} catch (e) { window.__tess = String(e && e.message || e); }
</script></body></html>`;

/** Vite dev server whose `/__tess?entry=<abs path>[&frames=N][&seed=S]` page runs a game. */
export async function serve(root: string, port = 0, index?: string): Promise<ViteDevServer> {
  const require = createRequire(import.meta.url);
  const render = require.resolve('@tessera/render');
  const scene = require.resolve('@tessera/scene');
  const html = PAGE(render, scene);
  // Own dependency cache per server: servers sharing one (tests, `tess dev` + MCP) re-optimize
  // under each other and the page gets 504 "Outdated Optimize Dep".
  const cacheDir = mkdtempSync(join(tmpdir(), 'tess-vite-'));
  const server = await createServer({
    configFile: false,
    logLevel: 'error',
    root,
    cacheDir,
    // The page imports the engine dynamically: crawl it up front, or deps found late (yaml)
    // re-optimize and reload the page mid-run (tess run --screenshot lost its frame).
    optimizeDeps: { entries: [render, scene] },
    server: { port, fs: { strict: false } },
    plugins: [
      ...plugins(),
      {
        name: 'tess-page',
        // YAML is fetched, not imported: tell the page instead of letting Vite reload it.
        // Assets are fetched too (Vite ignores them): reload the page to load the new file.
        handleHotUpdate({ file, server: s }) {
          if (ASSET.test(file)) {
            s.ws.send({ type: 'full-reload' });
            return [];
          }
          if (!isScene(file)) return;
          s.ws.send({ type: 'custom', event: 'tess:yaml', data: { file } });
          return [];
        },
        configureServer(s) {
          s.middlewares.use('/__tess', (_req, res) => {
            res.setHeader('content-type', 'text/html');
            res.end(html);
          });
          if (index) {
            s.middlewares.use((req, res, next) => {
              if (req.url !== '/' && req.url !== '/index.html') return next();
              res.setHeader('content-type', 'text/html');
              res.end(index);
            });
          }
        },
      },
    ],
  });
  const close = server.close.bind(server);
  server.close = async () => {
    await close();
    rmSync(cacheDir, { recursive: true, force: true });
  };
  await server.listen();
  return server;
}

export const pageUrl = (server: ViteDevServer, entry: string, params = '') =>
  new URL(
    `__tess?entry=${encodeURIComponent(entry)}${params}`,
    server.resolvedUrls?.local[0] ?? 'http://localhost:5173/',
  ).href;

/** Steps `frames` in headless Chromium (holding `presses`, see `tess run --press`) and saves a PNG. */
export async function screenshot(
  path: string,
  frames: number,
  seed: number,
  out: string,
  presses: string[] = [],
): Promise<void> {
  const ops = timeline(presses, frames);
  const server = await serve(dirname(path));
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(pageUrl(server, path, `&frames=0&seed=${seed}`));
    const status = await page
      .waitForFunction(() => (globalThis as { __tess?: string }).__tess, null, { timeout: 60_000 })
      .then((h) => h.jsonValue());
    if (status !== 'done') throw new Error(`game failed in browser: ${status}`);
    await page.evaluate(async (list) => {
      const t = (globalThis as unknown as { tess: Paused }).tess;
      for (const op of list) {
        if (op[0] === 'step') t.step(op[1]);
        else t[op[0]](op[1]);
      }
      await t.renderer.ready();
      t.renderer.render();
    }, ops);
    if (errors.length > 0) console.error(`browser errors:\n${errors.join('\n')}`);
    writeFileSync(out, await page.screenshot());
  } finally {
    await browser.close();
    await server.close();
  }
}

/** The parts of the page's `window.tess` (render `start`) that `screenshot` drives. */
interface Paused {
  step(n: number): void;
  press(name: string): void;
  release(name: string): void;
  renderer: { ready(): Promise<void>; render(): void };
}

export const launch = (headless = true) =>
  chromium.launch({
    headless,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });

const entryOf = (dir: string) =>
  ['scene.yaml', 'main.ts'].map((f) => join(dir, f)).find((f) => existsSync(f));

/** `tess dev <entry|dir>`: serves one game, or an index of `<dir>/<game>/{scene.yaml,main.ts}`. */
async function dev(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { port: { type: 'string', default: '5173' } },
  });
  const target = resolve(positionals[0] ?? '.');
  const port = toInt(values.port, 'port');
  if (!statSync(target).isDirectory()) {
    console.log(`tess dev: ${pageUrl(await serve(dirname(target), port), target)}`);
  } else {
    const links = readdirSync(target)
      .map((d) => [d, entryOf(join(target, d))] as const)
      .filter(([, entry]) => entry)
      .map(
        ([d, entry]) =>
          `<li><a href="/__tess?entry=${encodeURIComponent(entry ?? '')}">${d}</a></li>`,
      )
      .join('');
    const index = `<!doctype html><meta charset="utf-8"><title>Tessera</title><ul>${links}</ul>`;
    const server = await serve(target, port, index);
    console.log(`tess dev: ${server.resolvedUrls?.local[0]}`);
  }
  await new Promise(() => {});
  return 0;
}

async function buildCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { out: { type: 'string', default: 'dist' } },
  });
  const entry = positionals[0];
  if (!entry) throw new Error(`missing <entry>\n${USAGE}`);
  await buildGame(entry, values.out);
  console.log(`built ${resolve(values.out)}`);
  return 0;
}

/** Runs Vitest once; .tess modules compile unless the project's own config already does it. */
async function test(filters: string[]): Promise<number> {
  // Plain text when piped (agents, CI logs), like the `vitest` CLI.
  if (!process.stdout.isTTY) disableDefaultColors();
  const own = ['vitest.config.ts', 'vitest.config.js', 'vite.config.ts', 'vite.config.js'].some(
    (f) => existsSync(f),
  );
  const vitest = await startVitest(
    'test',
    filters,
    { run: true, ...(own ? {} : { config: false }) },
    own ? {} : { plugins: plugins() },
  );
  await vitest.close();
  return process.exitCode === undefined || process.exitCode === 0 ? 0 : 1;
}
