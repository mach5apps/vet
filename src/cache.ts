// The result cache: a check that passed is not run again while everything it read is the same.
//
// Every key is a content hash. A command (typecheck, lint, tests) is keyed on the files it can read:
// every file git sees in the app (for typecheck and lint, the TypeScript, JavaScript and JSON ones).
// A screen or flow is keyed on the exact files its bundle held: after each job vet asks the page's
// module registry (Metro's `__r.getModules()`) for every module it was served, app code and
// node_modules alike, and records them with their hashes, like a compiler's depfile. The next run
// hashes the same files again; any difference, a file added or removed under `sources`, a change
// to a `global` file, the job's own steps, vet itself, the browser or the environment, and it
// runs. Where vet can't read the registry (a production bundle), it keys the job on every file in
// the app instead.
//
// Only clean passes are kept: a failure, or a pass that needed a retry (flaky), always runs again.
// A pass seen on a warm dev server is kept as `warm` (its watcher could have missed an edit);
// `gate` takes only passes from a server started fresh for that run. `--no-cache` (or
// VET_NO_CACHE=1) runs everything and keeps the new passes. An entry older than VET_CACHE_HOURS
// (default 24) is not used: a screen that doesn't pin the clock draws the time of day.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import type { Loaded } from './config';
import type { Result } from './run';

const VERSION = 2;
/** Passes kept per job. */
const KEEP = 4;

export type Trust = 'fresh' | 'warm';

export interface Entry {
  key: string;
  /** When it passed (ms since epoch), and how long it took then. */
  at: number;
  ms: number;
  trust?: Trust;
  /** The module set it read (an id into `sets`), and its hash then. */
  set?: string;
  setHash?: string;
  result: Pick<Result, 'findings' | 'output'>;
  /** Screenshots it took: the name in .vet/shots, and the copy in the cache. */
  shots?: { name: string; blob: string }[];
}

interface Stat {
  size: number;
  mtime: number;
  ctime: number;
  ino: number;
  hash: string;
}

interface Store {
  version: number;
  /** Each job's last few passes, newest first: an edit undone finds its pass again. */
  entries: Record<string, Entry[]>;
  sets: Record<string, string[]>;
  /** The last run's time per job, pass or fail: the longest go first. */
  times: Record<string, number>;
}

const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex').slice(0, 32);

export const cacheOff = () => process.env.VET_NO_CACHE === '1';
const maxAge = () => (Number(process.env.VET_CACHE_HOURS) || 24) * 3600_000;

/** vet's own source, its browser and the app's environment: a change to any of them is a new key. */
function toolKey(cfg: Loaded): string {
  const root = resolve(import.meta.dir, '..');
  const parts: string[] = [];
  for (const d of ['src', 'bin']) {
    const dir = join(root, d);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) if (/\.(ts|js|json)$/.test(f)) parts.push(f, sha(readFileSync(join(dir, f))));
  }
  let pw = '';
  try {
    pw = JSON.parse(readFileSync(join(dirname(require.resolve('playwright-core/package.json')), 'package.json'), 'utf8')).version;
  } catch {
    pw = '?';
  }
  // The app's public environment is baked into its bundle (EXPO_PUBLIC_*); vet's own settings change what it does.
  const env = Object.entries(process.env).filter(([k]) => k.startsWith('EXPO_PUBLIC_') || k === 'VET_CHROME' || k === 'NODE_ENV').sort();
  return sha(JSON.stringify([VERSION, parts, pw, process.env.VET_CHROME ?? '', env, cfg.viewport, cfg.platforms, cfg.allow ?? [], cfg.preview, Bun.version]));
}

export class Cache {
  readonly dir: string;
  private store: Store;
  private stats: Record<string, Stat>;
  private dirty = false;
  private tool: string;
  private memo = new Map<string, string | null>();
  /** Hashes of the app's files as the run began: a pass is kept only if what it read still matches them. */
  private start = new Map<string, string | null>();
  private treeMemo?: string[];

  constructor(readonly cfg: Loaded, readonly read = !cacheOff()) {
    this.dir = process.env.VET_CACHE_DIR ? resolve(process.env.VET_CACHE_DIR) : join(cfg.stateDir, 'cache');
    this.store = this.load<Store>('results.json', { version: VERSION, entries: {}, sets: {}, times: {} });
    if (this.store.version !== VERSION) this.store = { version: VERSION, entries: {}, sets: {}, times: {} };
    this.stats = this.load<Record<string, Stat>>('stats.json', {});
    this.tool = toolKey(cfg);
    // Snapshot what the run starts from, so an edit made while it runs can't be recorded as passing.
    for (const f of this.tree()) this.start.set(f, this.hash(f));
  }

  private load<T>(name: string, empty: T): T {
    try {
      return JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as T;
    } catch {
      return empty;
    }
  }

  /**
   * The content hash of a file (null when it isn't there). A file whose size, mtime, ctime and inode
   * match the last run's is not read again (git's index does the same); ctime can't be set back.
   */
  hash(abs: string): string | null {
    const m = this.memo.get(abs);
    if (m !== undefined) return m;
    let h: string | null = null;
    try {
      const s = statSync(abs);
      if (s.isFile()) {
        const was = this.stats[abs];
        if (was && was.size === s.size && was.mtime === s.mtimeMs && was.ctime === s.ctimeMs && was.ino === s.ino) h = was.hash;
        else {
          h = sha(readFileSync(abs));
          this.stats[abs] = { size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs, ino: s.ino, hash: h };
          this.dirty = true;
        }
      } else if (s.isDirectory()) h = 'dir';
    } catch {
      h = null;
    }
    this.memo.set(abs, h);
    return h;
  }

  /** Every file git sees in the app: tracked, and untracked but not ignored. */
  tree(): string[] {
    if (this.treeMemo) return this.treeMemo;
    const r = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard', '--', '.'], { cwd: this.cfg.appDir, encoding: 'utf8', maxBuffer: 256 * 2 ** 20 });
    const files = r.status === 0 ? r.stdout.split('\0').filter(Boolean).map((f) => resolve(this.cfg.appDir, f)) : [];
    // Deleted but still tracked files are listed too; hash() gives them null.
    this.treeMemo = [...new Set(files)].sort();
    return this.treeMemo;
  }

  private hashList(files: string[]): string {
    return sha(files.map((f) => `${relative(this.cfg.appDir, f)}\0${this.hash(f) ?? '-'}`).join('\n'));
  }

  /** The key for a command: its argv and the hash of every file it may read. */
  commandKey(argv: string[], filter?: RegExp): string {
    const files = this.tree().filter((f) => !filter || filter.test(f));
    return sha(JSON.stringify([this.tool, 'cmd', argv, this.hashList(files)]));
  }

  /**
   * The part of a browser job's key known before it runs: its definition, vet, the global files,
   * and which files exist under the app's sources (a route added or removed changes every screen).
   */
  browserKey(def: unknown, serve: string): string {
    const rel = (f: string) => relative(this.cfg.appDir, f);
    const sources = (this.cfg.sources ?? []).map((s) => resolve(this.cfg.appDir, s));
    const tree = this.tree();
    const names = tree.filter((f) => sources.some((s) => f.startsWith(`${s}/`))).filter((f) => this.hash(f) !== null).map(rel);
    // The global files, and what else shapes a bundle without being a module in it.
    const always = [...(this.cfg.global ?? []), 'babel.config.js', 'metro.config.js', 'app.config.js', 'app.config.ts', 'app.json', 'package.json', 'bun.lock', 'tsconfig.json']
      .map((g) => resolve(this.cfg.appDir, g))
      .concat(tree.filter((f) => /(^|\/)\.env[^/]*$/.test(rel(f)) || rel(f).startsWith('patches/')));
    return sha(JSON.stringify([this.tool, 'web', serve, def, this.cfg.web?.command, this.cfg.web?.env, sha(names.join('\n')), this.hashList([...new Set(always)].sort())]));
  }

  /** Files a module name from the page's registry stands for (Metro's verbose names are relative to the app). */
  private moduleFiles(names: string[]): string[] {
    const out = new Set<string>();
    for (const raw of names) {
      if (!raw) continue;
      let n = raw.replace(/^\0/, '').replace(/\?.*$/, '');
      if (n.startsWith('shim:')) n = join('node_modules', n.slice(5));
      out.add(resolve(this.cfg.appDir, n));
    }
    return [...out].sort();
  }

  /**
   * A cached pass for this job and key, or undefined. `fresh` takes only passes seen on a server
   * started fresh for their run (gate).
   */
  get(name: string, key: string, opts: { fresh?: boolean } = {}): Entry | undefined {
    if (!this.read) return undefined;
    return (this.store.entries[name] ?? []).find((e) => {
      if (e.key !== key || Date.now() - e.at > maxAge()) return false;
      if (opts.fresh && e.trust === 'warm') return false;
      if (e.set) {
        const files = this.store.sets[e.set];
        if (!files || this.hashList(files) !== e.setHash) return false;
      }
      return (e.shots ?? []).every((s) => existsSync(join(this.dir, 'shots', s.blob)));
    });
  }

  /** Puts a cached pass's screenshots back where the run would have written them. */
  restoreShots(e: Entry): string[] {
    const dir = join(this.cfg.stateDir, 'shots');
    mkdirSync(dir, { recursive: true });
    return (e.shots ?? []).map((s) => {
      const to = join(dir, s.name);
      copyFileSync(join(this.dir, 'shots', s.blob), to);
      return to;
    });
  }

  /** Forgets the hashes read so far: call it after the checks ran, before keeping their passes. */
  refresh() {
    this.memo.clear();
  }

  /**
   * Keeps a clean pass. Call refresh() first, after the checks ran: a pass is kept only if the files it
   * read are as they were when the run began. `modules`: what the page's registry held (undefined: unknown, so the job is
   * keyed on every file in the app). Not kept when a file it read changed while the run went on.
   */
  put(name: string, key: string, r: Result, extra: { trust?: Trust; modules?: string[] } = {}): boolean {
    if (!r.ok || r.flaky || r.skipped || r.cached) return false;
    let set: string | undefined;
    let setHash: string | undefined;
    if ('modules' in extra) {
      const files = extra.modules ? this.moduleFiles(extra.modules) : this.tree();
      for (const f of files) {
        const was = this.start.get(f);
        if (was !== undefined && was !== this.hash(f)) return false;
      }
      const list = files.map((f) => relative(this.cfg.appDir, f));
      set = sha(list.join('\n'));
      this.store.sets[set] = list.map((f) => resolve(this.cfg.appDir, f));
      setHash = this.hashList(this.store.sets[set]);
    } else {
      for (const f of this.tree()) if (this.start.get(f) !== this.hash(f)) return false;
    }
    const shots = (r.shots ?? []).map((p) => {
      const bytes = readFileSync(p);
      const blob = `${sha(bytes)}.png`;
      mkdirSync(join(this.dir, 'shots'), { recursive: true });
      const to = join(this.dir, 'shots', blob);
      if (!existsSync(to)) writeFileSync(to, bytes);
      return { name: p.split('/').pop()!, blob };
    });
    const e: Entry = { key, at: Date.now(), ms: r.ms, trust: extra.trust, set, setHash, result: { findings: r.findings, output: r.output }, shots: shots.length ? shots : undefined };
    const same = (x: Entry) => x.key === key && x.set === set && x.setHash === setHash;
    this.store.entries[name] = [e, ...(this.store.entries[name] ?? []).filter((x) => !same(x))].slice(0, KEEP);
    this.dirty = true;
    return true;
  }

  /** The time a job took last (for ordering), or undefined. */
  time(name: string): number | undefined {
    return this.store.times[name];
  }

  noteTime(name: string, ms: number) {
    this.store.times[name] = ms;
    this.dirty = true;
  }

  save() {
    if (!this.dirty) return;
    // Sets no entry uses any more go.
    const kept = Object.values(this.store.entries).flat();
    const used = new Set(kept.map((e) => e.set));
    for (const k of Object.keys(this.store.sets)) if (!used.has(k)) delete this.store.sets[k];
    // Screenshots no entry holds go too.
    const blobs = new Set(kept.flatMap((e) => (e.shots ?? []).map((s) => s.blob)));
    const shotDir = join(this.dir, 'shots');
    if (existsSync(shotDir)) for (const f of readdirSync(shotDir)) if (!blobs.has(f)) rmSync(join(shotDir, f), { force: true });
    mkdirSync(this.dir, { recursive: true });
    for (const [name, data] of [['results.json', this.store], ['stats.json', this.stats]] as const) {
      const tmp = join(this.dir, `${name}.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, join(this.dir, name));
    }
    this.dirty = false;
  }
}

/** How long ago, for people. */
export function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}
