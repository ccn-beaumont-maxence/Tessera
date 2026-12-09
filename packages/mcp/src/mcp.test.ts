import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { screenshot } from '@tessera/cli';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTessServer, type TessServer } from './index';

// A copy of the platformer with a planted bug: enemies never turn back left.
const dir = resolve(import.meta.dirname, '../.tmp/buggy');
let tess: TessServer;
const client = new Client({ name: 'test', version: '0' });

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const first = (res.content as { type: string; text?: string; data?: string }[])[0];
  if (res.isError) throw new Error(first?.text);
  return first?.type === 'text' ? (first.text as string) : (first?.data as string);
};

beforeAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  cpSync(resolve(import.meta.dirname, '../../../examples/platformer'), dir, { recursive: true });
  const game = join(dir, 'enemy.tess');
  writeFileSync(game, readFileSync(game, 'utf8').replace('en.dir = -1;', 'en.dir = 1;'));
  tess = await createTessServer(join(dir, 'scene.yaml'));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await tess.server.connect(a);
  await client.connect(b);
}, 60_000);

afterAll(async () => {
  await client.close();
  await tess.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('tess-mcp', () => {
  it('lists the tools', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'input',
      'inspect',
      'logs',
      'open',
      'reload',
      'run',
      'screenshot',
      'set',
      'state',
      'step',
    ]);
  });

  it('finds a patrol bug using only MCP tools', async () => {
    const before = await call('state', { filter: 'Slime1' });
    expect(before).toMatch(/^paused: true\nframe 0\n@Score\{\}\n#\d+ Slime1 /);
    const id = Number(/#(\d+) Slime1/.exec(before)?.[1]);
    expect(await call('step', { frames: 300 })).toMatch(/^paused: true\nframe 300\n/);
    const enemy = await call('inspect', { entity: id });
    const num = (re: RegExp) => Number(re.exec(enemy)?.[1]);
    const range = num(/Enemy\{.*range:([-\d.]+)/);
    // Diagnosis: after 5 s the enemy is far outside startX ± range and still walking right.
    const x = num(/Transform2D\{position:\(([-\d.]+),/);
    expect(x - num(/Enemy\{.*startX:([-\d.]+)/)).toBeGreaterThan(range * 2);
    expect(num(/Enemy\{.*dir:([-\d.]+)/)).toBe(1);
    expect(enemy).toMatch(new RegExp(`^#${id} Slime1\n`));
  });

  it('edits state, simulates input and shows the result', async () => {
    const player = Number(/#(\d+) Player/.exec(await call('state', { filter: 'Player' }))?.[1]);
    expect(
      await call('set', {
        entity: player,
        component: 'Transform2D',
        field: 'position',
        value: [17.5, -2],
      }),
    ).toContain('Transform2D{position:(17.5,-2)}');
    expect(await call('step', { frames: 60 })).toContain('@Score{deaths:1}');
    await call('set', { resource: 'Score', field: 'coins', value: 5 });
    expect(await call('input', { name: 'pointer', at: [0.5, -0.25] })).toBe(
      'pointer at (0.5,-0.25)',
    );
    await expect(call('input', { name: 'pointer' })).rejects.toThrow('pointer needs at');
    await call('input', { name: 'move', down: true });
    const moved = await call('step', { frames: 30, filter: 'Player' });
    expect(Number(/Player Transform2D\{position:\(([\d.]+)/.exec(moved)?.[1])).toBeGreaterThan(1);
    expect(moved).toMatch(/@Score\{coins:\d+ deaths:1\}/);
    expect((await call('screenshot')).length).toBeGreaterThan(1000);
  });

  it('reports runtime errors and pauses the game', async () => {
    const player = Number(/#(\d+) Player/.exec(await call('state', { filter: 'Player' }))?.[1]);
    await call('set', { entity: player, component: 'RigidBody', field: 'type', value: 'static' });
    await call('run', { paused: false });
    await expect
      .poll(() => call('logs'), { timeout: 5000 })
      .toContain('unknown type "static" (use dynamic, fixed, kinematic)');
    expect(await call('state', { filter: 'none' })).toMatch(/^paused: true/);
    await expect(call('inspect', { entity: 9999 })).rejects.toThrow('entity #9999 does not exist');
    await expect(
      call('set', { entity: player, component: 'Nope', field: 'x', value: 1 }),
    ).rejects.toThrow('has no Nope');
    await expect(call('set', { entity: player, field: 'x', value: 1 })).rejects.toThrow(
      /^set needs entity and component \(e\.g\. Transform2D\), or resource$/,
    );
    expect(await call('reload')).toContain('@Score{}');
    expect(await call('open', { entry: join(dir, 'scene.yaml') })).toMatch(
      /^paused: true\nframe 0/,
    );
    expect(await call('logs')).toBe('(no logs)');
  });

  it('draws the stepped frame, like tess run --screenshot', async () => {
    const scene = join(dir, 'fall.yaml');
    writeFileSync(
      scene,
      'dimension: 2d\nentities:\n  - name: Ball\n    Transform2D: { position: [0, 4] }\n    Sprite: {}\n    RigidBody: {}\n    Collider: {}\n',
    );
    const out = join(dir, 'fall.png');
    await screenshot(scene, 30, 1, out);
    await call('open', { entry: scene });
    await call('step', { frames: 30 });
    // Let the paused render loop redraw before capturing.
    await new Promise((r) => setTimeout(r, 100));
    expect(await call('screenshot')).toBe(readFileSync(out).toString('base64'));
  });

  it('state caps repeated names unless filtered', async () => {
    const scene = join(dir, 'many.yaml');
    const coin = '  - name: Coin\n    Transform2D: {}\n';
    writeFileSync(scene, `dimension: 2d\nentities:\n${coin.repeat(12)}`);
    await call('open', { entry: scene });
    expect(await call('state')).toContain('Coin x2 more');
    expect((await call('state', { filter: 'Coin' })).match(/ Coin /g)).toHaveLength(12);
  });
});

describe('tess-mcp without a startup game', () => {
  it('asks for open, then runs the game', { timeout: 60_000 }, async () => {
    // Serve examples/, not the repo: assets other tests rewrite under the root reload the page.
    vi.spyOn(process, 'cwd').mockReturnValue(resolve(import.meta.dirname, '../../../examples'));
    const idle = await createTessServer();
    vi.restoreAllMocks();
    const c = new Client({ name: 'idle', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await idle.server.connect(a);
    await c.connect(b);
    try {
      const res = await c.callTool({ name: 'state', arguments: {} });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain('call `open`');
      const opened = await c.callTool({
        name: 'open',
        arguments: { entry: resolve(import.meta.dirname, '../../../examples/arena/scene.yaml') },
      });
      expect(JSON.stringify(opened.content)).toContain('@Game{}');
      await c.callTool({ name: 'input', arguments: { name: 'move', down: true } });
      const moved = await c.callTool({ name: 'step', arguments: { frames: 30, filter: 'Player' } });
      expect(JSON.stringify(moved.content)).toMatch(/Player Transform3D\{position:\([1-9]/);
    } finally {
      await c.close();
      await idle.close();
    }
  });
});
