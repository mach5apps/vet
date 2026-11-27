// Which checks a change needs. A changed file reaches the tests and screens that import it, and
// nothing else; a change to a global file (package.json, the config) reaches everything. A file the
// config imports (shared fixtures) reaches the screens whose setup it changes (configdeps.ts).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import type { Loaded } from './config';
import { configImports, screensChangedBy } from './configdeps';
import { changedFiles, mergeBaseOf } from './git';
import { affectedBy, buildGraph, routeFiles } from './graph';
import { parseFlow, type Step } from './steps';

export interface Plan {
  changed: string[];
  everything: boolean;
  typecheck: boolean;
  tests: string[];
  screens: string[];
  flows: string[];
  reasons: Record<string, string>;
  /** What vet couldn't decide, and so ran to be safe: said, not passed off as reached. */
  unsure?: string[];
}

// The global files every app gets (config.ts). A file the app added to `global` that vet.config.ts
// imports can be traced instead, and plan says so.
const DEFAULT_GLOBAL = new Set(['package.json', 'app.json', 'vet.config.ts', 'tsconfig.json', 'metro.config.js', 'bun.lock']);

const glob = (pattern: string, cwd: string) => [...new Bun.Glob(pattern).scanSync({ cwd, absolute: true })];

export function testFiles(cfg: Loaded): string[] {
  return (cfg.tests?.files ?? []).flatMap((p) => glob(p, cfg.appDir));
}

export function flowFiles(cfg: Loaded): Record<string, string> {
  if (!cfg.flows) return {};
  const dir = resolve(cfg.appDir, cfg.flows);
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.flow')).map((f) => [f.replace(/\.flow$/, ''), readFileSync(join(dir, f), 'utf8')]));
}

/** `base`: the commit the change is measured from, to compare the config's screens against. */
export async function planFor(cfg: Loaded, changed: string[], base?: string): Promise<Plan> {
  const rel = (f: string) => relative(cfg.appDir, f);
  const global = new Set((cfg.global ?? []).map((g) => resolve(cfg.appDir, g)));
  const tests = testFiles(cfg);
  const flows = flowFiles(cfg);
  const reasons: Record<string, string> = {};
  const hit = changed.find((f) => global.has(f));
  const configDeps = configImports(cfg);
  if (hit) {
    for (const k of [...tests.map(rel), ...Object.keys(cfg.screens).map((s) => `screen ${s}`), ...Object.keys(flows).map((f) => `flow ${f}`)]) reasons[k] = `${rel(hit)} changed`;
    const traceable = configDeps.has(hit) && !DEFAULT_GLOBAL.has(rel(hit));
    const unsure = traceable
      ? [`${rel(hit)} is in \`global\`, so everything ran. vet.config.ts imports it, so vet can trace it instead: take it out of \`global\` and a change to it reaches only the screens whose setup it changes, and the tests that import it.`]
      : undefined;
    return { changed, everything: true, typecheck: true, tests, screens: Object.keys(cfg.screens), flows: Object.keys(flows), reasons, unsure };
  }
  const unsure: string[] = [];
  const graph = buildGraph(cfg, cfg.tests?.files.map((p) => p.split('*')[0]) ?? []);
  const reach = affectedBy(graph, changed);
  const why = (files: string[]) => {
    const f = files.find((x) => reach.has(x));
    if (!f) return undefined;
    const direct = changed.find((c) => c === f);
    return direct ? `${rel(f)} changed` : `imports a changed file (${changed.filter((c) => reach.has(c)).map(rel).slice(0, 3).join(', ')})`;
  };
  const testHits = tests.filter((t) => {
    const r = why([t]);
    if (r) reasons[rel(t)] = r;
    return r !== undefined;
  });
  const screenHits = Object.entries(cfg.screens).filter(([name, s]) => {
    const r = why(routeFiles(cfg.appDir, s.file));
    if (r) reasons[`screen ${name}`] = r;
    return r !== undefined;
  }).map(([n]) => n);
  // Files vet.config.ts imports reach the screens whose setup they change.
  const deps = changed.filter((f) => f !== resolve(cfg.appDir, 'vet.config.ts') && configDeps.has(f));
  if (deps.length) {
    const c = await screensChangedBy(cfg, deps, base);
    const via = deps.map(rel).join(', ');
    const hits = 'unsure' in c ? Object.keys(cfg.screens) : c.changed;
    if ('unsure' in c) unsure.push(`${c.unsure}: every screen runs`);
    for (const n of hits) {
      if (screenHits.includes(n)) continue;
      screenHits.push(n);
      reasons[`screen ${n}`] = 'unsure' in c ? `can't tell whether ${via} changed its setup` : `its setup in vet.config.ts changed (${via})`;
    }
  }
  // A flow runs when it changed, when a screen it names (`# screens:`) runs, or when a file that
  // draws one of the test ids it uses is reached by the change: no header needed to stay scoped.
  const drawers = idIndex(graph.files);
  const flowWhy = (name: string, text: string): string | undefined => {
    if (changed.includes(resolve(cfg.appDir, cfg.flows!, `${name}.flow`))) return 'the flow changed';
    const parsed = parseFlow(text);
    const s = parsed.screens.find((x) => screenHits.includes(x));
    if (s) return `covers screen ${s}`;
    for (const id of idsOf(parsed.steps)) {
      const f = drawers(id).find((x) => reach.has(x));
      if (f) return `uses ${id}, drawn in ${rel(f)}`;
    }
    return undefined;
  };
  const flowHits = Object.entries(flows).filter(([name, text]) => {
    const r = flowWhy(name, text);
    if (r) reasons[`flow ${name}`] = r;
    return r !== undefined;
  }).map(([n]) => n);
  const typecheck = changed.some((f) => /\.(tsx?|jsx?)$/.test(f) && (graph.imports.has(f) || reach.has(f)));
  return { changed, everything: false, typecheck, tests: testHits, screens: screenHits, flows: flowHits, reasons, unsure: unsure.length ? unsure : undefined };
}

export const planFromGit = (cfg: Loaded, base: string) =>
  planFor(cfg, changedFiles(cfg.repoDir, base).filter((f) => !f.includes('/.vet/') && !/\/\.vet-base-/.test(f)), mergeBaseOf(cfg.repoDir, base));

/** The test ids a flow touches. */
function idsOf(steps: Step[]): string[] {
  const ids = new Set<string>();
  for (const st of steps) if ('target' in st && 'id' in st.target) ids.add(st.target.id);
  return [...ids];
}

/**
 * Which source files draw a test id: the id quoted literally ("start"), or a template that makes
 * it (`buy-${item.id}` draws buy-keepers-bunk).
 */
function idIndex(files: string[]) {
  const text = new Map(files.map((f) => [f, readFileSync(f, 'utf8')] as const));
  const memo = new Map<string, string[]>();
  return (id: string) => {
    let hit = memo.get(id);
    if (hit) return hit;
    const needles = [`"${id}"`, `'${id}'`, `\`${id}\``];
    const parts = id.split('-');
    for (let i = parts.length - 1; i > 0; i--) needles.push(`\`${parts.slice(0, i).join('-')}-\${`);
    hit = files.filter((f) => needles.some((n) => text.get(f)!.includes(n)));
    memo.set(id, hit);
    return hit;
  };
}
