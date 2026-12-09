import { World } from '@tessera/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  listener,
  playMusic,
  playSound,
  setListener,
  setSoundPosition,
  setVolume,
  soundLog,
  stopMusic,
  stopSound,
} from './index';

vi.mock('@tessera/assets', () => ({ loadSound: async () => ({}) }));

describe('audio (headless)', () => {
  it('logs requests and keeps bus volumes', () => {
    const w = new World();
    stopSound(w, playSound(w, 'coin.wav'));
    playMusic(w, 'theme.ogg');
    playMusic(w, 'theme.ogg');
    stopMusic(w);
    setVolume(w, 'sfx', 2);
    for (let i = 0; i < 40; i++) playSound(w, `s${i}.wav`, { bus: 'ui' });
    const log = soundLog(w);
    expect(log).toHaveLength(32);
    expect(log.at(-1)).toEqual({ frame: 0, url: 's39.wav', bus: 'ui' });
    expect(playSound(w, 'a.wav', { pitch: 2, position: { x: 1, y: 2 } })).toBe(43);
    playMusic(w, '');
    setListener(w, { x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
    expect(listener(w).position).toEqual({ x: 1, y: 2, z: 3 });
  });
});

// Minimal Web Audio stand-in: every node connects and records what the code sets.
const node = () => ({ gain: { value: 1 }, connect: <T>(n: T) => n });
const panners: { refDistance: number; positionX: { value: number } }[] = [];
class FakeContext {
  static allow = false;
  static resumes = 0;
  state = 'suspended';
  destination = {};
  listener = {};
  createGain = node;
  createBufferSource = () => ({ ...node(), playbackRate: { value: 1 }, start() {}, stop() {} });
  createPanner = () => {
    const p = { ...node(), refDistance: 1, positionX: { value: 0 }, positionY: { value: 0 } };
    panners.push(Object.assign(p, { positionZ: { value: 0 } }));
    return p;
  };
  resume() {
    FakeContext.resumes++;
    if (FakeContext.allow) this.state = 'running';
    return Promise.resolve();
  }
}

describe('audio (browser)', () => {
  beforeAll(() => {
    vi.stubGlobal('AudioContext', FakeContext);
    vi.stubGlobal('window', new EventTarget());
  });
  afterAll(() => vi.unstubAllGlobals());
  const tick = () => new Promise((r) => setTimeout(r));

  it('keeps trying to unlock on taps until the context runs', async () => {
    playSound(new World(), 'a.wav');
    window.dispatchEvent(new Event('pointerup'));
    await tick();
    FakeContext.allow = true;
    window.dispatchEvent(new Event('touchend'));
    await tick();
    window.dispatchEvent(new Event('keydown'));
    expect(FakeContext.resumes).toBe(2);
  });

  it('plays 2D sounds at full volume under the camera and moves them', async () => {
    const w = new World();
    setListener(w, { x: 0, y: 0, z: 10 }, { x: 0, y: 0, z: 0, w: 1 });
    const id = playSound(w, 'engine.wav', { loop: true, position: { x: 1, y: 2 } });
    await tick();
    setSoundPosition(w, id, { x: 5, y: 0 });
    expect(panners[0]).toMatchObject({ refDistance: 10, positionX: { value: 5 } });
  });
});
