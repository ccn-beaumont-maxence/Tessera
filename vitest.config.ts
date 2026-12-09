import { defineConfig } from 'vitest/config';
// Relative import so the config bundler inlines the TypeScript plugin.
import { tess } from './packages/compiler/src/vite.ts';

export default defineConfig({
  plugins: [tess()],
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/vscode-tess/*.test.ts',
      'examples/**/*.test.ts',
      'benchmarks/*.test.ts',
    ],
    coverage: {
      // Browser and CLI code is covered by Playwright-driven tests, not line coverage.
      include: ['packages/{core,headless,compiler,scene,physics}/src/**/*.ts'],
      exclude: ['**/*.test.ts'],
      // Floors at today's coverage: raise them as tests are added, never lower them.
      // compiler is under-reported: .tess compiled by the Vite plugin runs outside v8 coverage.
      thresholds: {
        'packages/{core,headless}/src/**': { lines: 90, branches: 90 },
        'packages/compiler/src/**': { lines: 79, branches: 68 },
        'packages/scene/src/**': { lines: 94, branches: 86 },
        'packages/physics/src/**': { lines: 97, branches: 94 },
      },
    },
  },
});
