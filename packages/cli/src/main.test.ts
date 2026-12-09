import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sceneMain } from './build';
import { launch, loadGame, main, pageUrl, serve } from './main';
import { plugins } from './vite';

const example = (name: string) =>
  resolve(import.meta.dirname, '../../../examples', name, 'main.ts');

describe('tess run', () => {
  afterEach(() => vi.restoreAllMocks());

  it('dumps a headless run', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['run', example('basic-3d'), '--frames', '30', '--dump'])).toBe(0);
    const out = String(log.mock.calls[0]?.[0]);
    expect(out.split('\n')[0]).toBe('frame 30');
    expect(out).toContain('#5 Cube Transform3D');
  });

  it('reports bad arguments in one line', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(['run', example('basic-3d'), '--frames', '1.5'])).toBe(1);
    expect(err).toHaveBeenCalledWith('tess: --frames must be a non-negative integer, got "1.5"');
    expect(await main(['nope'])).toBe(1);
    expect(await main(['run', resolve(import.meta.dirname, 'index.ts')])).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('must `export default');
  });

  it('prints help and exits 0', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['help'])).toBe(0);
    expect(await main(['run', '--help'])).toBe(0);
    expect(String(log.mock.calls[1]?.[0])).toContain(
      '--frames N         fixed 60 Hz steps to run (default 0)',
    );
  });

  it('holds input over frame ranges and filters the dump', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const scene = resolve(import.meta.dirname, '../../../examples/platformer/scene.yaml');
    const args = ['run', scene, '--frames', '60', '--filter', 'Player'];
    // Out of order on purpose: the hold must continue across frame 30.
    expect(await main([...args, '--press', 'move.right@30-60', '--press', 'move.right@0-30'])).toBe(
      0,
    );
    const lines = String(log.mock.calls[0]?.[0]).split('\n');
    expect(lines.slice(0, 2)).toEqual(['frame 60', '@Score{coins:2}']);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('Player Transform2D{position:(6,0.5)}');
    // Overlap: the inner range ending at 20 must not release the outer hold.
    expect(await main([...args, '--press', 'move.right@0-60', '--press', 'move.right@10-20'])).toBe(
      0,
    );
    expect(String(log.mock.calls[1]?.[0]).split('\n')[2]).toContain(
      'Player Transform2D{position:(6,0.5)}',
    );
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main([...args, '--press', 'jump'])).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain('expected <action|key>@<from>[-<to>]');
  });

  it('resolves engine imports for a game outside the workspace', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tess-'));
    const server = await createServer({
      configFile: false,
      logLevel: 'error',
      root: dir,
      plugins: plugins(),
    });
    try {
      const id = await server.environments.ssr.pluginContainer.resolveId(
        '@tessera/compiler/runtime',
        join(dir, 'game.tess'),
      );
      expect(id?.id).toBe(resolve(import.meta.dirname, '../../compiler/src/runtime.ts'));
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes a screenshot at a given frame', { timeout: 60_000 }, async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = join(mkdtempSync(join(tmpdir(), 'tess-')), 'shot.png');
    expect(await main(['run', example('basic-2d'), '--frames', '120', '--screenshot', out])).toBe(
      0,
    );
    const png = readFileSync(out);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.length).toBeGreaterThan(3000);
  });

  it('screenshots a scene without scripts', { timeout: 60_000 }, async () => {
    // Its engine deps used to be found late: Vite re-optimized and reloaded the page mid-run.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'tess-'));
    const scene = join(dir, 'scene.yaml');
    writeFileSync(
      scene,
      'dimension: 3d\nentities:\n  - Transform3D: { position: [0, 0, -5] }\n    Mesh: {}\n',
    );
    for (let i = 0; i < 2; i++) {
      const args = ['run', scene, '--frames', '5', '--screenshot', join(dir, 'shot.png')];
      expect(await main(args)).toBe(0);
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('tess dev page', () => {
  it('runs the game loop in real time', { timeout: 60_000 }, async () => {
    const entry = example('basic-3d');
    const server = await serve(resolve(entry, '..'));
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(pageUrl(server, entry));
      await page.waitForFunction(() => (globalThis as { __tess?: string }).__tess === 'done');
      // Waits for frames rather than a fixed delay: CI renders slowly with a software GPU.
      await page.waitForFunction(
        () =>
          (globalThis as unknown as { tess: { world: { frame: number } } }).tess.world.frame > 10,
      );
    } finally {
      await browser.close();
      await server.close();
    }
  });
});

describe('YAML scenes', () => {
  const sceneFile = resolve(import.meta.dirname, '../../../examples/scene-2d/scene.yaml');

  it('plays headless without wiring code', async () => {
    const { World } = await import('@tessera/core');
    const { press, runFrames, find } = {
      ...(await import('@tessera/input')),
      ...(await import('@tessera/headless')),
    };
    const w = new World();
    await (await loadGame(sceneFile)).setup(w);
    press(w, 'move');
    runFrames(w, 120);
    const { Score } = await import('../../../examples/scene-2d/game');
    expect(w.resource(Score).value).toBe(2);
    expect(() => find(w, 'Player')).not.toThrow();
  });

  it('applies YAML edits without reloading the page', { timeout: 60_000 }, async () => {
    const dir = resolve(import.meta.dirname, '../.tmp/hmr');
    rmSync(dir, { recursive: true, force: true });
    cpSync(resolve(sceneFile, '..'), dir, { recursive: true });
    cpSync(resolve(sceneFile, '../../platformer/hero.png'), join(dir, 'hero.png'));
    const file = join(dir, 'scene.yaml');
    const server = await serve(dir);
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(pageUrl(server, file));
      await page.waitForFunction(() => (globalThis as { __tess?: string }).__tess === 'done');
      await page.evaluate(() => {
        (globalThis as { marker?: number }).marker = 1;
      });
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace('position: [2, 2] }', 'position: [2, 3.5] }'),
      );
      await page.waitForFunction(
        () => {
          const g = globalThis as unknown as {
            tess: {
              world: {
                entities(): Iterable<number>;
                nameOf(e: number): string;
                components(e: number): [{ name: string }, { position: { y: number } }][];
              };
            };
          };
          const w = g.tess.world;
          for (const e of w.entities()) {
            if (w.nameOf(e) !== 'Ledge') continue;
            return w
              .components(e)
              .some(([t, v]) => t.name === 'Transform2D' && v.position.y === 3.5);
          }
          return false;
        },
        null,
        { timeout: 10_000 },
      );
      expect(await page.evaluate(() => (globalThis as { marker?: number }).marker)).toBe(1);
      // An edited image is fetched again: the page reloads.
      writeFileSync(join(dir, 'hero.png'), readFileSync(join(dir, 'hero.png')));
      await page.waitForFunction(
        () => (globalThis as { marker?: number }).marker === undefined,
        null,
        {
          timeout: 10_000,
        },
      );
    } finally {
      await browser.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reference games in the browser', () => {
  it('responds to keyboard input', { timeout: 60_000 }, async () => {
    const entry = resolve(import.meta.dirname, '../../../examples/platformer/scene.yaml');
    const server = await serve(resolve(entry, '..'));
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(pageUrl(server, entry));
      await page.waitForFunction(() => (globalThis as { __tess?: string }).__tess === 'done');
      const playerX = () =>
        page.evaluate(() => {
          type W = {
            entities(): Iterable<number>;
            nameOf(e: number): string;
            components(e: number): [{ name: string }, { position: { x: number } }][];
          };
          const w = (globalThis as unknown as { tess: { world: W } }).tess.world;
          for (const e of w.entities()) {
            if (w.nameOf(e) !== 'Player') continue;
            const t = w.components(e).find(([c]) => c.name === 'Transform2D');
            return t?.[1].position.x ?? NaN;
          }
          return NaN;
        });
      const before = await playerX();
      await page.keyboard.down('ArrowRight');
      // Poll while the key is held: passes as soon as the player has walked 1 m.
      await expect
        .poll(async () => (await playerX()) - before, { timeout: 10_000 })
        .toBeGreaterThan(1);
      await page.keyboard.up('ArrowRight');
    } finally {
      await browser.close();
      await server.close();
    }
  });
});

describe('tess build and tess test', () => {
  it('builds a static site that runs the game', { timeout: 120_000 }, async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = mkdtempSync(join(tmpdir(), 'tess-dist-'));
    const scene = resolve(import.meta.dirname, '../../../examples/arena/scene.yaml');
    expect(await main(['build', scene, '--out', out])).toBe(0);
    const { preview } = await import('vite');
    const server = await preview({
      configFile: false,
      logLevel: 'error',
      root: out,
      build: { outDir: out },
      preview: { port: 0 },
    });
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(server.resolvedUrls?.local[0] ?? '');
      await page.waitForFunction(
        () => (globalThis as { __tess?: string }).__tess === 'done',
        null,
        { timeout: 30_000 },
      );
      // Slow CI runners render few frames per second: wait for them instead of a fixed delay.
      await page.waitForFunction(
        () =>
          (globalThis as unknown as { tess: { world: { frame: number } } }).tess.world.frame > 5,
        null,
        { timeout: 30_000 },
      );
    } finally {
      await browser.close();
      await server.close();
    }
  });

  it('bundles the other scenes listed under scenes:', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tess-scenes-'));
    writeFileSync(join(dir, 'a.yaml'), 'dimension: 2d\nscenes: [./b.yaml]\n');
    writeFileSync(join(dir, 'b.yaml'), 'dimension: 2d\nscripts: [./b.ts]\n');
    const main = await sceneMain(join(dir, 'a.yaml'), 'render', 'scene');
    expect(main).toContain(JSON.stringify(join(dir, 'b.yaml')));
    expect(main).toContain(`import * as s0 from ${JSON.stringify(join(dir, 'b.ts'))};`);
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs project tests with .tess support', { timeout: 120_000 }, async () => {
    const { spawnSync } = await import('node:child_process');
    const bin = resolve(import.meta.dirname, '../bin/tess.js');
    const root = resolve(import.meta.dirname, '../../..');
    const res = spawnSync('node', [bin, 'test', 'examples/parity'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(res.stdout + res.stderr).toContain('2 passed');
    expect(res.status).toBe(0);
  });
});
