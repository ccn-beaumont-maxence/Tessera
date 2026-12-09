import { resource, type Vec2, vec2, type World } from '@tessera/core';

/**
 * Button action: list of buttons, e.g. `jump: [Space, KeyW, PadA]`.
 * Axis action: `move: { left: [KeyA], right: [KeyD], up: [KeyW], down: [KeyS], stick: PadLeft }`.
 * Buttons are KeyboardEvent.code names, MouseLeft/MouseRight/MouseMiddle (touch = MouseLeft),
 * or PadA/PadB/PadX/PadY/PadLB/PadRB/PadLT/PadRT/PadBack/PadStart/PadUp/PadDown/PadLeft/PadRight.
 */
export type Bindings = Record<string, string[] | AxisBinding>;
export interface AxisBinding {
  left?: string[];
  right?: string[];
  up?: string[];
  down?: string[];
  stick?: 'PadLeft' | 'PadRight';
}

const InputState = resource(
  'Input',
  () => ({
    bindings: {} as Bindings,
    /** Raw buttons currently held (written by DOM listeners or `press`). */
    buttons: new Set<string>(),
    /** Buttons pressed since the last step: a tap shorter than a step still counts once. */
    pressed: new Set<string>(),
    /** A gamepad was connected at the last poll (its buttons are released when it goes). */
    pad: false,
    sticks: { PadLeft: vec2(), PadRight: vec2() },
    /** Pointer in normalized device coordinates: (-1,-1) bottom-left, (1,1) top-right. */
    pointer: vec2(),
    /** Viewport width / height (pointer NDC to world); 16:9 headless. */
    aspect: 16 / 9,
    /** Element the pointer and aspect are measured on (see `setCanvas`); null = the window. */
    view: null as Element | null,
    down: new Set<string>(),
    prev: new Set<string>(),
    axes: new Map<string, Vec2>(),
  }),
  { internal: true },
);

const PAD_BUTTONS = [
  'PadA',
  'PadB',
  'PadX',
  'PadY',
  'PadLB',
  'PadRB',
  'PadLT',
  'PadRT',
  'PadBack',
  'PadStart',
  '',
  '',
  'PadUp',
  'PadDown',
  'PadLeft',
  'PadRight',
];
const MOUSE = ['MouseLeft', 'MouseMiddle', 'MouseRight'];

/** Button names bindings accept: KeyboardEvent.code values (UI Events spec) plus Mouse and Pad. */
export const BUTTONS: readonly string[] = [
  ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `Key${c}`),
  ...[...'0123456789'].map((d) => `Digit${d}`),
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  ...['Up', 'Down', 'Left', 'Right'].map((d) => `Arrow${d}`),
  ...['Shift', 'Control', 'Alt', 'Meta'].flatMap((m) => [`${m}Left`, `${m}Right`]),
  ...[1, 2, 3, 4, 5].map((n) => `Lang${n}`),
  ...`Space Enter Escape Tab Backspace CapsLock ContextMenu Delete Insert Home End PageUp PageDown
  Help Minus Equal BracketLeft BracketRight Semicolon Quote Backquote Backslash Comma Period Slash
  IntlBackslash IntlRo IntlYen Convert NonConvert KanaMode NumLock ScrollLock Pause PrintScreen
  Fn FnLock`.split(/\s+/),
  ...MOUSE,
  ...PAD_BUTTONS.filter((b) => b),
];

/** True for a name in BUTTONS or a numpad code (Numpad0, NumpadEnter...). */
export const isButton = (name: string): boolean =>
  BUTTONS.includes(name) || /^Numpad\w+$/.test(name);
const DEADZONE = 0.2;

/** Declares actions and schedules the `Input` system (add it before gameplay systems). */
export function addInput(world: World, bindings: Bindings): void {
  for (const [name, b] of Object.entries(bindings)) {
    if (!Array.isArray(b) && (typeof b !== 'object' || b === null)) {
      throw new Error(
        `input: action "${name}" must be a list of buttons or {left,right,up,down,stick}`,
      );
    }
  }
  const s = world.resource(InputState);
  s.bindings = bindings;
  world.addSystem({ name: 'Input', reads: [], writes: [InputState], run: update });
  if (typeof window !== 'undefined' && !attached.has(s)) attach(world);
  attached.add(s);
}

/** Input states already listening to the DOM (a scene change calls addInput again). */
const attached = new WeakSet<object>();

function update(world: World): void {
  const s = world.resource(InputState);
  pollGamepad(s);
  const prev = s.prev;
  s.prev = s.down;
  s.down = prev;
  s.down.clear();
  for (const name in s.bindings) {
    const b = s.bindings[name] as Bindings[string];
    if (Array.isArray(b)) {
      if (any(s, b)) s.down.add(name);
      continue;
    }
    let a = s.axes.get(name);
    if (!a) {
      a = vec2();
      s.axes.set(name, a);
    }
    a.x = (any(s, b.right) ? 1 : 0) - (any(s, b.left) ? 1 : 0);
    a.y = (any(s, b.up) ? 1 : 0) - (any(s, b.down) ? 1 : 0);
    if (b.stick && a.x === 0 && a.y === 0) vec2.copy(s.sticks[b.stick], a);
    const len = vec2.len(a);
    if (len > 1) vec2.scale(a, 1 / len, a);
    if (len > 0) s.down.add(name);
  }
  s.pressed.clear();
}

function any(s: State, list: string[] | undefined): boolean {
  if (!list) return false;
  for (const b of list) if (s.buttons.has(b) || s.pressed.has(b)) return true;
  return false;
}

function action(world: World, name: string) {
  const s = world.resource(InputState);
  if (!(name in s.bindings)) {
    const known = Object.keys(s.bindings).join(', ') || 'none; call addInput first';
    throw new Error(`input: unknown action "${name}" (defined: ${known})`);
  }
  return s;
}

/** True while the action is held (axis actions: while non-zero). */
export const isDown = (world: World, name: string): boolean => action(world, name).down.has(name);

/** True only on the step the action went down. */
export function wasPressed(world: World, name: string): boolean {
  const s = action(world, name);
  return s.down.has(name) && !s.prev.has(name);
}

/** True only on the step the action was let go. */
export function wasReleased(world: World, name: string): boolean {
  const s = action(world, name);
  return !s.down.has(name) && s.prev.has(name);
}

const ZERO: Readonly<Vec2> = Object.freeze(vec2());

/** Axis action value, length <= 1, y up. Read-only. */
export function axis(world: World, name: string): Readonly<Vec2> {
  return action(world, name).axes.get(name) ?? ZERO;
}

/** Pointer position in normalized device coordinates. Read-only. */
export const pointer = (world: World): Readonly<Vec2> => world.resource(InputState).pointer;

/** Moves the pointer to (x, y) in normalized device coordinates (headless tests, tess mcp). */
export function point(world: World, x: number, y: number): void {
  const p = world.resource(InputState).pointer;
  p.x = x;
  p.y = y;
}

/** Viewport width / height. */
export const aspect = (world: World): number => world.resource(InputState).aspect;

/** Measures the pointer and aspect on `canvas` instead of the window (render's `start` calls it). */
export function setCanvas(world: World, canvas: Element): void {
  const s = world.resource(InputState);
  s.view = canvas;
  measure(s);
}

const rect = (s: State) =>
  s.view?.getBoundingClientRect() ?? {
    left: 0,
    top: 0,
    width: window.innerWidth,
    height: window.innerHeight,
  };

function measure(s: State): void {
  const r = rect(s);
  s.aspect = r.width / Math.max(r.height, 1);
}

/**
 * Holds a raw button, the first button bound to an action, or one direction of an axis action
 * (`move.left`) (headless tests, replays).
 */
export function press(world: World, buttonOrAction: string): void {
  down(world.resource(InputState), firstButton(world, buttonOrAction));
}

function down(s: State, button: string): void {
  s.buttons.add(button);
  s.pressed.add(button);
}

export function release(world: World, buttonOrAction: string): void {
  world.resource(InputState).buttons.delete(firstButton(world, buttonOrAction));
}

function firstButton(world: World, name: string): string {
  const bindings = world.resource(InputState).bindings;
  // Action names may contain dots (`ui.confirm`): the full name first, then `action.direction`.
  const dot = name.lastIndexOf('.');
  const dir = bindings[name] || dot < 0 ? undefined : name.slice(dot + 1);
  const actionName = dir === undefined ? name : name.slice(0, dot);
  const b = bindings[actionName];
  if (!b) {
    if (isButton(name)) return name;
    const known = Object.keys(bindings).join(', ') || 'none; call addInput first';
    throw new Error(`input: unknown action or key "${name}" (actions: ${known})`);
  }
  if (dir !== undefined && Array.isArray(b))
    throw new Error(
      `input: "${actionName}" is a button action, it has no directions (use ${actionName})`,
    );
  if (dir !== undefined && !['left', 'right', 'up', 'down'].includes(dir))
    throw new Error(`input: unknown direction "${dir}" (use ${actionName}.left/right/up/down)`);
  const list = Array.isArray(b)
    ? b
    : dir
      ? b[dir as 'left']
      : (b.right ?? b.up ?? b.left ?? b.down);
  const first = list?.[0];
  if (!first) throw new Error(`input: action "${name}" has no button to press`);
  return first;
}

type State = ReturnType<typeof InputState.create>;

function pollGamepad(s: State): void {
  const pads = typeof navigator !== 'undefined' ? navigator.getGamepads?.() : undefined;
  let pad: Gamepad | null = null;
  if (pads) for (const p of pads) if (p && !pad) pad = p;
  if (!pad) {
    // Unplugged: release its buttons once (headless `press(w, 'PadA')` must survive).
    if (s.pad) {
      for (const name of PAD_BUTTONS) s.buttons.delete(name);
      vec2.copy(ZERO, s.sticks.PadLeft);
      vec2.copy(ZERO, s.sticks.PadRight);
    }
    s.pad = false;
    return;
  }
  s.pad = true;
  for (let i = 0; i < pad.buttons.length; i++) {
    const name = PAD_BUTTONS[i];
    if (!name) continue;
    if (pad.buttons[i]?.pressed) s.buttons.add(name);
    else s.buttons.delete(name);
  }
  stick(pad, s.sticks.PadLeft, 0);
  stick(pad, s.sticks.PadRight, 2);
}

function stick(pad: Gamepad, out: Vec2, ix: number): void {
  const x = pad.axes[ix] ?? 0;
  const y = -(pad.axes[ix + 1] ?? 0);
  const dead = Math.hypot(x, y) < DEADZONE;
  out.x = dead ? 0 : x;
  out.y = dead ? 0 : y;
}

function attach(world: World): void {
  const s = world.resource(InputState);
  const bound = () => {
    const set = new Set<string>();
    for (const b of Object.values(s.bindings)) {
      for (const list of Array.isArray(b) ? [b] : [b.left, b.right, b.up, b.down]) {
        for (const k of list ?? []) set.add(k);
      }
    }
    return set;
  };
  window.addEventListener('keydown', (e) => {
    if (bound().has(e.code)) e.preventDefault();
    down(s, e.code);
  });
  window.addEventListener('keyup', (e) => s.buttons.delete(e.code));
  // A touch tap fires no pointermove first: every pointer event records the position.
  const move = (e: PointerEvent) => {
    const r = rect(s);
    s.pointer.x = ((e.clientX - r.left) / Math.max(r.width, 1)) * 2 - 1;
    s.pointer.y = 1 - ((e.clientY - r.top) / Math.max(r.height, 1)) * 2;
  };
  const up = (e: PointerEvent) => {
    move(e);
    s.buttons.delete(MOUSE[e.button] ?? 'MouseLeft');
  };
  window.addEventListener('pointerdown', (e) => {
    move(e);
    down(s, MOUSE[e.button] ?? 'MouseLeft');
  });
  window.addEventListener('pointerup', up);
  // The browser took the gesture over (scroll, system UI): the touch is over.
  window.addEventListener('pointercancel', up);
  window.addEventListener('pointermove', move);
  measure(s);
  window.addEventListener('resize', () => measure(s));
  window.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('blur', () => s.buttons.clear());
}
