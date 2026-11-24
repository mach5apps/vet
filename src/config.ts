// An app's vet.config.ts: where its code lives, how to typecheck and test it, how to serve it
// on the web, and its screens (a route plus the steps that set it up).
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface Screen {
  /** The route to open, e.g. "/" or "/settings". */
  route: string;
  /** The route's file, relative to the app. Its imports (and its layouts) decide when it is affected. */
  file: string;
  /** Steps run after opening the route and before the checks (see steps.ts). */
  steps?: string[];
}

export interface VetConfig {
  /** Directories holding the app's source, relative to the app. Imports outside them are ignored. */
  sources: string[];
  /** Import prefixes and the directory each maps to, relative to the app, e.g. {"@/": "src/"}. */
  aliases?: Record<string, string>;
  /** Files that, when changed, make every check run (package.json, app.json, the config itself). */
  global?: string[];
  typecheck?: string[];
  /** A linter. `affected` runs it on the changed source files only (appended); `gate` runs it with `all`. */
  lint?: { command: string[]; all?: string[] };
  tests?: { files: string[]; command: string[] };
  web: { command: string[]; port: number; env?: Record<string, string>; ready?: string };
  viewport?: { width: number; height: number };
  screens: Record<string, Screen>;
  /** Directory of *.flow files, relative to the app. */
  flows?: string;
  /** Finding rules to report but not count (e.g. ["target-size"] while a fix waits). */
  allow?: string[];
}

export interface Loaded extends VetConfig {
  /** Absolute path of the app (the directory holding vet.config.ts). */
  appDir: string;
  /** Absolute path of the git repository. */
  repoDir: string;
  /** Where vet keeps its state: screenshots, logs, the last report. */
  stateDir: string;
}

export const defineConfig = (c: VetConfig) => c;

export async function loadConfig(from = process.cwd(), app?: string): Promise<Loaded> {
  let dir = resolve(from, app ?? '.');
  while (!existsSync(join(dir, 'vet.config.ts'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('No vet.config.ts here or above. Run vet from an app, or pass --app <dir>.');
    dir = up;
  }
  const mod = await import(join(dir, 'vet.config.ts'));
  const config = (mod.default ?? mod) as VetConfig;
  let repo = dir;
  while (!existsSync(join(repo, '.git')) && dirname(repo) !== repo) repo = dirname(repo);
  return {
    viewport: { width: 390, height: 844 },
    global: ['package.json', 'app.json', 'vet.config.ts', 'tsconfig.json', 'metro.config.js', 'bun.lock'],
    ...config,
    appDir: dir,
    repoDir: repo,
    stateDir: join(dir, '.vet'),
  };
}
