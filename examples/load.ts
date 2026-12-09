import { readFileSync } from 'node:fs';
import { loadWorld } from '@tessera/cli';
import type { World } from '@tessera/core';

/** Loads `<dir>/scene.yaml` with its game script swapped for `game.ts` or `game.tess`. */
export function loadExample(
  dir: string,
  script: 'game.ts' | 'game.tess',
  seed = 1,
): Promise<World> {
  return loadWorld(`${dir}/scene.yaml`, seed, (p) =>
    readFileSync(p, 'utf8').replace(/\.\/game\.(ts|tess)\b/, `./${script}`),
  );
}
