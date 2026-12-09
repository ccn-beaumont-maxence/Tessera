import { fileURLToPath } from 'node:url';
import { tess } from '@tessera/compiler/vite';
import type { Plugin } from 'vite';

const here = fileURLToPath(import.meta.url);

/**
 * The .tess compiler, plus `@tessera/*` imports resolved from this engine when the game's own
 * directory cannot (a game outside a pnpm workspace: compiled .tess imports engine packages).
 */
export function plugins(): Plugin[] {
  return [
    tess(),
    {
      name: 'tess-engine',
      async resolveId(id, importer, options) {
        if (!id.startsWith('@tessera/')) return null;
        const own = { ...options, skipSelf: true };
        return (await this.resolve(id, importer, own)) ?? this.resolve(id, here, own);
      },
    },
  ];
}
