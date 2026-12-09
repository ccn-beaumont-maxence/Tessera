import { BUTTONS, isButton } from '@tessera/input';
import { isMap, isSeq, LineCounter, type Node, parseDocument } from 'yaml';

/** File access, injected so scenes load the same way in Node (CLI) and the browser (Vite). */
export interface SceneIO {
  read(path: string): Promise<string>;
  /** Imports a script module (shared module graph with the engine). */
  load(path: string): Promise<Record<string, unknown>>;
  /** URL the runtime should use for an asset file (images, models, sounds). */
  url(path: string): string;
  /** False when an asset file is missing (checked at load, with the YAML line). */
  exists?(path: string): boolean;
}

/** Component name -> fields, as written in YAML. */
export type Spec = Record<string, Record<string, unknown>>;

/** Points at a YAML node to build `file:line: message` errors. */
export class Loc {
  constructor(
    readonly file: string,
    private readonly root: Node | null,
    private readonly lines: LineCounter,
    readonly path: (string | number)[] = [],
  ) {}

  at(...path: (string | number)[]): Loc {
    return new Loc(this.file, this.root, this.lines, [...this.path, ...path]);
  }

  /** Line of the deepest existing node on this path. */
  line(): number {
    let node: unknown = this.root;
    let best = node;
    for (const k of this.path) {
      if (isMap(node) || isSeq(node)) node = node.get(k, true);
      else break;
      if (node) best = node;
      else break;
    }
    const range = (best as { range?: [number] } | null)?.range;
    return range ? this.lines.linePos(range[0]).line : 1;
  }

  fail(message: string): never {
    throw new Error(`${this.file}:${this.line()}: ${message}`);
  }
}

export interface EntityDef {
  key: string;
  /** Key of the parent entity (`children:` in YAML). */
  parent: string | null;
  name: string;
  spec: Spec;
  loc: Loc;
}

/** An entity as written (prefab merged in), with its children: a placed entity or a prefab. */
export interface Tree {
  name: string;
  /** The prefab it extends ('' when none). */
  prefab: string;
  spec: Spec;
  loc: Loc;
  children: Tree[];
}

export interface Parsed {
  path: string;
  dimension: '2d' | '3d';
  scripts: string[];
  /** Other scenes loadScene() may switch to (absolute paths). */
  scenes: string[];
  systems: string[];
  input: Record<string, unknown> | null;
  physics: { gravity?: number[] } | null;
  /** Language code -> source text -> translation. */
  strings: Record<string, Record<string, string>>;
  resources: Spec;
  prefabs: Record<string, Tree>;
  entities: EntityDef[];
  /** Every YAML file this scene depends on (hot reload). */
  files: string[];
  loc: Loc;
}

const TOP_KEYS = [
  'dimension',
  'scripts',
  'scenes',
  'systems',
  'input',
  'physics',
  'strings',
  'resources',
  'prefabs',
  'entities',
];

export async function readYaml(path: string, io: SceneIO): Promise<{ data: unknown; loc: Loc }> {
  const lines = new LineCounter();
  const doc = parseDocument(await io.read(path), { lineCounter: lines, prettyErrors: false });
  const err = doc.errors[0];
  if (err) {
    const line = err.linePos?.[0]?.line ?? 1;
    throw new Error(`${path}:${line}: ${err.message.split('\n')[0]}`);
  }
  return { data: doc.toJS(), loc: new Loc(path, doc.contents as Node | null, lines) };
}

export const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

/** Resolves `rel` against directory `dir` (POSIX paths). */
export function join(dir: string, rel: string): string {
  if (rel.startsWith('/')) return rel;
  const parts = (dir + rel).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.') out.push(p);
  }
  return out.join('/');
}

/** File names the engine loads as assets (images, models, sounds). */
export const ASSET = /\.(png|jpe?g|webp|gif|svg|gltf|glb|mp3|ogg|wav|m4a)$/i;
/** Fields that hold asset paths: `image`, `model`, `sound`, or names ending in Image, Model, Sound. */
const ASSET_FIELD = /^(image|model|sound)$|(Image|Model|Sound)$/;
/**
 * A relative path to an asset file, in an asset field. URLs (`http:`, `data:`) and root paths
 * (`/hero.png`, served as is) are not.
 */
const isAsset = (field: string, v: string) =>
  ASSET_FIELD.test(field) && ASSET.test(v) && !/^([a-z]+:|\/)/i.test(v);

const AXIS_KEYS = ['left', 'right', 'up', 'down', 'stick'];

/** Checks `input:` bindings: button names, axis keys and sticks. */
function checkInput(input: Record<string, unknown>, loc: Loc): void {
  const buttons = (v: unknown, at: Loc) => {
    if (!Array.isArray(v)) return at.fail('expected a list of buttons, e.g. [Space, PadA]');
    for (const [i, b] of v.entries()) {
      if (typeof b !== 'string' || !isButton(b))
        at.at(i).fail(
          `unknown button "${String(b)}"${suggest(String(b), BUTTONS) || ' (use KeyboardEvent.code names like KeyA, Space, ArrowLeft, or MouseLeft, PadA)'}`,
        );
    }
  };
  for (const [action, b] of Object.entries(input)) {
    const at = loc.at(action);
    if (!isObj(b)) {
      buttons(b, at);
      continue;
    }
    for (const [k, v] of Object.entries(b)) {
      if (!AXIS_KEYS.includes(k))
        at.at(k).fail(
          `unknown axis key "${k}"${suggest(k, AXIS_KEYS)} (use ${AXIS_KEYS.join(', ')})`,
        );
      if (k !== 'stick') buttons(v, at.at(k));
      else if (v !== 'PadLeft' && v !== 'PadRight')
        at.at(k).fail(`stick must be PadLeft or PadRight, got ${JSON.stringify(v)}`);
    }
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export async function parseScene(path: string, io: SceneIO): Promise<Parsed> {
  const { data, loc: root } = await readYaml(path, io);
  const loc: Loc = root;
  if (!isObj(data)) return loc.fail('a scene is a map with `dimension` and `entities`');
  for (const k of Object.keys(data)) {
    if (!TOP_KEYS.includes(k))
      return loc.at(k).fail(`unknown key "${k}" (use ${TOP_KEYS.join(', ')})`);
  }
  const dir = dirOf(path);
  const files = [path];
  const dimension = data.dimension;
  if (dimension !== '2d' && dimension !== '3d')
    return loc.at('dimension').fail('dimension must be 2d or 3d');

  const list = (key: string): string[] => {
    const v = data[key] ?? [];
    if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
      return loc.at(key).fail(`${key} must be a list of names`);
    }
    return v;
  };

  let input: unknown = data.input ?? null;
  let inputLoc = loc.at('input');
  if (typeof input === 'string') {
    const file = join(dir, input);
    files.push(file);
    ({ data: input, loc: inputLoc } = await readYaml(file, io));
  }
  if (input !== null && !isObj(input))
    return loc.at('input').fail('input must map action names to buttons');
  if (input) checkInput(input, inputLoc);

  const strings: Parsed['strings'] = {};
  const rawStrings = data.strings ?? {};
  if (!isObj(rawStrings))
    return loc
      .at('strings')
      .fail('strings maps languages to translation files: strings: { ja: ./ja.yaml }');
  for (const [lang, v] of Object.entries(rawStrings)) {
    let table = v;
    let at = loc.at('strings', lang);
    if (typeof v === 'string') {
      const file = join(dir, v);
      files.push(file);
      ({ data: table, loc: at } = await readYaml(file, io));
    }
    if (!isObj(table) || !Object.values(table).every((t) => typeof t === 'string'))
      return at.fail(
        `strings ${lang}: map each source text to its translation ("Coins {0}": "コイン {0}")`,
      );
    strings[lang] = table as Record<string, string>;
  }

  const physics = data.physics ?? null;
  if (physics !== null && !isObj(physics))
    return loc.at('physics').fail('physics must be a map, e.g. { gravity: [0, -9.81] }');
  for (const [k, v] of Object.entries(physics ?? {})) {
    if (k !== 'gravity')
      return loc
        .at('physics', k)
        .fail(`unknown physics key "${k}"${suggest(k, ['gravity'])} (use gravity)`);
    if (!Array.isArray(v) || v.length < 2 || v.length > 3 || !v.every((n) => typeof n === 'number'))
      return loc
        .at('physics', k)
        .fail(`gravity expects [x, y] or [x, y, z], got ${JSON.stringify(v)}`);
  }

  const resources = data.resources ?? {};
  if (!isObj(resources))
    return loc.at('resources').fail('resources must map resource names to fields');

  const prefabs: Parsed['prefabs'] = {};
  const prefabData = data.prefabs ?? {};
  if (!isObj(prefabData))
    return loc.at('prefabs').fail('prefabs must map names to a file or components');
  // Entity grammar, for placed entities and prefabs alike: components, name, prefab, children.
  const tree = (e: unknown, l: Loc): Tree => {
    if (!isObj(e))
      return l.fail('each entity is a map of components (plus optional name, prefab, children)');
    const { name = '', prefab, children = [], ...rest } = e;
    if (typeof name !== 'string') return l.at('name').fail('name must be a string');
    if (!Array.isArray(children)) return l.at('children').fail('children must be a list');
    let spec = toSpec(rest, l, io);
    const base = typeof prefab === 'string' ? prefabs[prefab] : undefined;
    if (prefab !== undefined) {
      if (!base)
        return l
          .at('prefab')
          .fail(
            `unknown prefab "${String(prefab)}"${String(prefab) in prefabData ? ' (a prefab can only extend prefabs declared above it)' : suggest(String(prefab), Object.keys(prefabs))}`,
          );
      spec = mergeSpec(base.spec, spec);
    }
    const own = children.map((c, i) => tree(c, l.at('children', i)));
    return {
      name,
      prefab: base ? String(prefab) : '',
      spec,
      loc: l,
      children: [...(base?.children ?? []), ...own],
    };
  };
  for (const [name, v] of Object.entries(prefabData)) {
    if (typeof v === 'string') {
      const file = join(dir, v);
      files.push(file);
      const p = await readYaml(file, io);
      prefabs[name] = tree(p.data, p.loc);
    } else prefabs[name] = tree(v, loc.at('prefabs', name));
  }

  const entityData = data.entities ?? [];
  if (!Array.isArray(entityData)) return loc.at('entities').fail('entities must be a list');
  const roots = entityData.map((e, i) => tree(e, loc.at('entities', i)));
  const names = new Map<string, number>();
  const count = (list: Tree[]): void => {
    for (const t of list) {
      if (t.name) names.set(t.name, (names.get(t.name) ?? 0) + 1);
      count(t.children);
    }
  };
  count(roots);
  const entities: EntityDef[] = [];
  // Pre-order: a parent is always spawned before its children. Hot reload pairs entities by
  // key: a unique name, else name or prefab + rank among same-kind siblings, so inserting an
  // entity of another kind does not shift live state onto the wrong one.
  const walk = (list: Tree[], parent: string | null, prefix: string): void => {
    const rank = new Map<string, number>();
    for (const t of list) {
      const kind = t.name || t.prefab;
      const n = rank.get(kind) ?? 0;
      rank.set(kind, n + 1);
      const key = t.name && names.get(t.name) === 1 ? t.name : `${prefix}${kind}#${n}`;
      entities.push({ key, parent, name: t.name, spec: t.spec, loc: t.loc });
      walk(t.children, key, `${key}/`);
    }
  };
  walk(roots, null, '');

  return {
    path,
    dimension,
    scripts: list('scripts').map((s) => join(dir, s)),
    scenes: list('scenes').map((s) => join(dir, s)),
    systems: list('systems'),
    input: input as Record<string, unknown> | null,
    physics: physics as Parsed['physics'],
    strings,
    resources: toSpec(resources, loc.at('resources'), io),
    prefabs,
    entities,
    files,
    loc,
  };
}

/**
 * Asset paths become runtime URLs here, resolved against the file they are written in (prefab
 * files included; for spawn overrides from code, the prefab's file).
 */
export function toSpec(v: unknown, loc: Loc, io: SceneIO): Spec {
  if (!isObj(v)) loc.fail('expected a map of components');
  const spec: Spec = {};
  for (const [k, fields] of Object.entries(v)) {
    if (fields === null) spec[k] = {};
    else if (isObj(fields)) spec[k] = fields;
    else loc.at(k).fail(`${k} must be a map of fields (use {} for defaults)`);
    const out = spec[k] as Record<string, unknown>;
    for (const [f, val] of Object.entries(out)) {
      if (typeof val !== 'string' || !isAsset(f, val)) continue;
      const path = join(dirOf(loc.file), val);
      if (io.exists?.(path) === false)
        loc
          .at(k, f)
          .fail(`${k}.${f}: file not found "${val}" (paths are relative to this YAML file)`);
      out[f] = io.url(path);
    }
  }
  return spec;
}

/** Prefab components overridden field by field by the entity's. */
export function mergeSpec(base: Spec, over: Spec): Spec {
  const out: Spec = {};
  for (const [k, v] of Object.entries(base)) out[k] = { ...v };
  for (const [k, v] of Object.entries(over)) out[k] = { ...out[k], ...v };
  return out;
}

/** ` (did you mean X?)` when a close name exists. */
export function suggest(name: string, options: readonly string[]): string {
  let best = '';
  let bestD = Math.max(2, Math.floor(name.length / 3)) + 1;
  for (const o of options) {
    const d = distance(name.toLowerCase(), o.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  return best ? ` (did you mean ${best}?)` : '';
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        (prev[j] as number) + 1,
        (cur[j - 1] as number) + 1,
        (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length] as number;
}
