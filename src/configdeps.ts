// What vet.config.ts imports from the app (test fixtures, say), and which screens a change to one of
// those files reaches. A screen's steps are strings the config builds, often from shared fixtures
// (`state ${JSON.stringify({ journal })}`), so a fixture change reaches the screens whose steps it
// changes, not every check. vet tells which by loading the config as it was at the base, with the
// changed files as they were there, and comparing each screen's setup.
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

import type { Loaded, Screen } from './config';
import { showAt } from './git';

const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const transpiler = new Bun.Transpiler({ loader: 'tsx' });

function resolveFile(base: string): string | undefined {
  for (const f of [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => join(base, `index${e}`))]) {
    if (existsSync(f) && statSync(f).isFile()) return f;
  }
  return undefined;
}

/** The relative imports in a module's text, resolved from `file`'s directory. */
function importsIn(file: string, text: string): { spec: string; file: string }[] {
  if (file.endsWith('.json')) return [];
  let specs: string[] = [];
  try {
    specs = transpiler.scanImports(text).map((i) => i.path);
  } catch {
    return [];
  }
  return specs.filter((s) => s.startsWith('.')).flatMap((spec) => {
    const f = resolveFile(resolve(dirname(file), spec));
    return f && !f.includes('/node_modules/') ? [{ spec, file: f }] : [];
  });
}

export const configFile = (cfg: Loaded) => join(cfg.appDir, 'vet.config.ts');

/** Every app file vet.config.ts imports, directly or not, with what each imports. */
export function configImports(cfg: Loaded): Map<string, { spec: string; file: string }[]> {
  const out = new Map<string, { spec: string; file: string }[]>();
  const queue = [configFile(cfg)];
  while (queue.length) {
    const f = queue.pop()!;
    if (out.has(f)) continue;
    const deps = importsIn(f, readFileSync(f, 'utf8'));
    out.set(f, deps);
    for (const d of deps) queue.push(d.file);
  }
  return out;
}

export type ScreenChange = { changed: string[] } | { unsure: string };

/**
 * The screens whose setup (route, file or steps) differs between the config at `rev` and now, when
 * `changedDeps` (files the config imports, not the config itself) changed. `unsure` when vet can't
 * load the config as it was.
 */
export async function screensChangedBy(cfg: Loaded, changedDeps: string[], rev: string | undefined): Promise<ScreenChange> {
  const names = changedDeps.map((f) => relative(cfg.appDir, f)).join(', ');
  if (!rev) return { unsure: `vet.config.ts imports ${names}, and without a base vet can't tell which screens' setup it changed` };
  const graph = configImports(cfg);
  // The changed files, and every file between them and the config: each loaded as a copy beside the
  // original (so its own imports still resolve), pointing at the other copies.
  const shadowed = new Set(changedDeps);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [f, deps] of graph) {
      if (shadowed.has(f) || !deps.some((d) => shadowed.has(d.file))) continue;
      shadowed.add(f);
      grew = true;
    }
  }
  const tag = `.vet-base-${process.pid}-${Date.now()}`;
  const copyOf = (f: string) => join(dirname(f), `${tag}.${basename(f)}`);
  const written: string[] = [];
  try {
    for (const f of shadowed) {
      let text = changedDeps.includes(f) ? showAt(cfg.repoDir, rev, f) : readFileSync(f, 'utf8');
      // Added since the base: nothing there imported it.
      text ??= f.endsWith('.json') ? '{}' : 'export {};';
      for (const d of importsIn(f, text)) {
        if (!shadowed.has(d.file)) continue;
        const to = relative(dirname(f), copyOf(d.file));
        for (const quote of ["'", '"']) text = text.split(`${quote}${d.spec}${quote}`).join(`${quote}${to.startsWith('.') ? to : `./${to}`}${quote}`);
      }
      writeFileSync(copyOf(f), text);
      written.push(copyOf(f));
    }
    const mod = await import(copyOf(configFile(cfg)));
    const before = ((mod.default ?? mod) as { screens?: Record<string, Screen> }).screens ?? {};
    const same = (a?: Screen, b?: Screen) => JSON.stringify(a) === JSON.stringify(b);
    return { changed: Object.keys(cfg.screens).filter((n) => !same(cfg.screens[n], before[n])) };
  } catch (e) {
    return { unsure: `vet.config.ts imports ${names}, and vet couldn't load the config as it was at the base to compare (${(e as Error).message.split('\n')[0]})` };
  } finally {
    for (const f of written) rmSync(f, { force: true });
  }
}
