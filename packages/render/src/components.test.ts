import { World } from '@tessera/core';
import { describe, expect, it } from 'vitest';
import { Animate, Animator, Sprite, SpriteAnimate, SpriteAnimation } from './components';

describe('Animator', () => {
  it('advances its time with the simulation, scaled by speed', () => {
    const w = new World();
    w.addSystem(Animate);
    const a = w.add(w.spawn(), Animator, { speed: 0.5 });
    for (let i = 0; i < 60; i++) w.step();
    expect(a.time).toBeCloseTo(0.5);
  });
});

describe('SpriteAnimation', () => {
  it('plays named clips from their start and flags the end of a one-shot clip', () => {
    const w = new World();
    w.addSystem(SpriteAnimate);
    const e = w.spawn();
    const sprite = w.add(e, Sprite);
    const clips = { idle: [0, 1], attack: [4, 5, 6] };
    const a = w.add(e, SpriteAnimation, { clips, clip: 'idle', fps: 10 });
    for (let i = 0; i < 9; i++) w.step();
    expect(sprite.frame).toBe(1);
    Object.assign(a, { clip: 'attack', loop: false });
    w.step();
    expect([sprite.frame, a.done]).toEqual([4, false]);
    for (let i = 0; i < 18; i++) w.step();
    expect([sprite.frame, a.done]).toEqual([6, true]);
    a.clip = 'run';
    expect(() => w.step()).toThrow('SpriteAnimation: no clip "run" (clips: idle, attack)');
  });
});
