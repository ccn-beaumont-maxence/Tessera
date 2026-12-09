import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// AGENTS.md caps docs/tess-spec.md at ~2000 tokens; raising this limit must be a deliberate choice.
it('keeps docs/tess-spec.md within its token budget', () => {
  const spec = readFileSync(`${import.meta.dirname}/../docs/tess-spec.md`, 'utf8');
  expect(spec.length).toBeLessThanOrEqual(7200);
});
