// The import graph of an app's source, built in a few milliseconds with Bun's transpiler.
// `affectedBy` answers: which files can a change to these files reach?
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Loaded } from './config';

const EXTS = ['.ts', '.tsx', '.js', '.jsx'];
// A module can have platform files beside it (storage.ts, storage.web.ts, storage.ios.ts): an
// import of it reaches every one of them.
const PLATFORMS = ['', '.web', '.native', '.ios', '.android'];

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXTS.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

function candidates(base: string): string[] {
  const stripped = base.replace(/\.(tsx?|jsx?)$/, '');
  const found: string[] = [];
  for (const stem of [stripped, join(stripped, 'index')]) {
    for (const plat of PLATFORMS) for (const ext of EXTS) if (existsSync(stem + plat + ext)) found.push(stem + plat + ext);
    if (found.length) return found;
  }
  return existsSync(base) && statSync(base).isFile() ? [base] : found;
}

export interface Graph {
  files: string[];
  imports: Map<string, string[]>;
  importers: Map<string, string[]>;
}

export function buildGraph(cfg: Loaded, extraRoots: string[] = []): Graph {
  const files = [...new Set([...cfg.sources, ...extraRoots].flatMap((s) => walk(resolve(cfg.appDir, s))))];
  const aliases = Object.entries(cfg.aliases ?? {}).map(([k, v]) => [k, resolve(cfg.appDir, v)] as const);
  const imports = new Map<string, string[]>();
  const importers = new Map<string, string[]>();
  const t = new Bun.Transpiler({ loader: 'tsx' });
  for (const f of files) {
    let specs: string[] = [];
    try {
      specs = t.scanImports(readFileSync(f, 'utf8')).map((i) => i.path);
    } catch {
      // A file that does not parse imports nothing; typecheck will say why.
    }
    const deps: string[] = [];
    for (const s of specs) {
      const alias = aliases.find(([k]) => s.startsWith(k));
      const base = alias ? join(alias[1], s.slice(alias[0].length)) : s.startsWith('.') ? resolve(dirname(f), s) : '';
      if (base) deps.push(...candidates(base));
    }
    imports.set(f, deps);
    for (const d of deps) importers.set(d, [...(importers.get(d) ?? []), f]);
  }
  return { files, imports, importers };
}

/** Every file that imports, directly or not, one of `changed` (the changed files included). */
export function affectedBy(g: Graph, changed: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...changed];
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const i of g.importers.get(f) ?? []) queue.push(i);
  }
  return seen;
}

/** A route's own file plus the _layout files that wrap it (Expo Router). */
export function routeFiles(appDir: string, file: string): string[] {
  const abs = resolve(appDir, file);
  const out = [abs];
  let dir = dirname(abs);
  while (dir.startsWith(appDir) && dir !== appDir) {
    for (const plat of PLATFORMS) for (const ext of ['.tsx', '.ts']) {
      const l = join(dir, `_layout${plat}${ext}`);
      if (existsSync(l)) out.push(l);
    }
    if (dir.endsWith('/app')) break;
    dir = dirname(dir);
  }
  return out;
}
