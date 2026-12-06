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

/** A platform the app ships on. */
export type Target = 'ios' | 'android' | 'web';

export interface VetConfig {
  /**
   * Where the app ships. Default ['ios', 'android']: a phone app, whose web build is only vet's
   * preview of it. With 'web', the app ships on the web too, and the checks only a browser can
   * fail count against it. `vet init --web` or `--no-web` sets this.
   */
  platforms?: Target[];
  /**
   * vet's web preview: screens and flows run in a browser on the web build, in seconds. Default
   * true. false runs no browser at all (`vet init --no-preview`): affected, proof and gate check
   * types, lint and tests, and screens and flows run only on a device (`vet device`).
   */
  preview?: boolean;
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
  /** The web dev server vet's preview runs on. Needed unless `preview` is false. */
  web?: {
    command: string[];
    port: number;
    env?: Record<string, string>;
    ready?: string;
    /**
     * The app exported as static files, for `gate` and `proof` (and `--built`): `command` runs from
     * the app with `env` (over `web.env`) and writes `dir`, served with index.html for every route.
     * The app's test hooks (`window.__vet`) must be on in that build: key them on a variable in `env`.
     */
    build?: { command: string[]; dir: string; env?: Record<string, string> };
  };
  viewport?: { width: number; height: number };
  /**
   * The time zone the preview's browser, the tests and the dev server run in (an IANA name), so a
   * flow's `clock at 2026-11-24T09:00:00` and a fixed epoch in its `state` mean the same moment on
   * every machine. Default UTC: a gate that passes in the cloud passes on a Mac at UTC−5 too.
   */
  timezone?: string;
  screens: Record<string, Screen>;
  /** Directory of *.flow files, relative to the app. */
  flows?: string;
  /** Finding rules to report but not count (e.g. ["target-size"] while a fix waits). */
  allow?: string[];
  /** Running the flows on an iOS simulator or Android emulator with Maestro (`vet device`). */
  native?: Native;
}

/** The build on the device: what Maestro launches, and the scheme its links go to. */
export interface NativeApp {
  appId: string;
  scheme: string;
  slug: string;
}

export interface Native {
  /**
   * What runs the flows on the device: 'maestro' (the default), or 'agemu' (agentic-emulator: vet
   * runs each step itself, a screen read in milliseconds; only on agemu-* simulators and emulators).
   * `--driver` or VET_DRIVER overrides it for a run.
   */
  driver?: 'maestro' | 'agemu';
  /**
   * The build to drive. Defaults to app.json's bundle id (iOS) or package (Android), scheme and slug.
   * A function gets the platform and whether it is a release build, for a dev variant's own id.
   */
  app?: Partial<NativeApp> | ((o: { platform: 'ios' | 'android'; release: boolean }) => Partial<NativeApp>);
  /** A test id on screen once the app has started. Every launch waits for it. */
  ready: string;
  /** Metro for the dev build, started like the web server and reused. `{port}` is replaced. */
  server?: { command: string[]; port: number; env?: Record<string, string> };
  /** Run before the suite, from the app (reset a test account, seed a backend). Failing stops the run. */
  before?: string[];
  /** Parameters for every flow (`maestro test -e`), and the environment of `before`. */
  env?: Record<string, string>;
  /** Android: more ports to `adb reverse` besides Metro's (a local backend's, say). */
  reverse?: number[];
  /** A directory of hand-written Maestro flows (`*.yaml`, not under `subflows/`) to run beside the .flow files. */
  maestro?: string;
  /** Where `shot` baselines live, per platform (`<dir>/<platform>/<name>.png`). Default flows/baselines. */
  baselines?: string;
  /** Similarity a screenshot must reach against its baseline, in percent. Default 97. */
  threshold?: number;
  /**
   * Android: the AVD vet boots when no device is up (VET_AVD overrides it; else the first AVD).
   * Name the one the screenshot baselines were recorded on: they depend on the device.
   */
  android?: { avd?: string };
  /**
   * `vet device build <platform>`: the command that builds and installs the dev build, from the app.
   * Default `bunx expo run:<platform> --no-bundler`. vet records the tree's native fingerprint after it.
   */
  build?: { android?: string[]; ios?: string[]; env?: Record<string, string> };
  /**
   * Check, before any flow, that the dev build on the device was built from this tree's native code
   * (@expo/fingerprint). Default true; false skips it.
   */
  fingerprint?: boolean;
  /** Minutes Maestro may print nothing before vet stops it and says which flow it was on. Default 5. */
  idleMinutes?: number;
}

export interface Loaded extends VetConfig {
  platforms: Target[];
  /** The time zone everything runs in (`timezone`, default UTC). */
  timezone: string;
  preview: boolean;
  /** Absolute path of the app (the directory holding vet.config.ts). */
  appDir: string;
  /** Absolute path of the git repository. */
  repoDir: string;
  /** Where vet keeps its state: screenshots, logs, the last report. */
  stateDir: string;
}

/** Whether the app ships on the web (not only previews on it). */
export const shipsWeb = (cfg: Pick<Loaded, 'platforms'>) => cfg.platforms.includes('web');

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
  if (config.preview !== false && !config.web) throw new Error(`${join(dir, 'vet.config.ts')} has no web server for the preview: add one (web: { command, port }), or set preview: false.`);
  let repo = dir;
  while (!existsSync(join(repo, '.git')) && dirname(repo) !== repo) repo = dirname(repo);
  // Every process vet starts (the tests, the dev server, the build) inherits the zone.
  const timezone = config.timezone ?? 'UTC';
  process.env.TZ = timezone;
  return {
    timezone,
    viewport: { width: 390, height: 844 },
    global: ['package.json', 'app.json', 'vet.config.ts', 'tsconfig.json', 'metro.config.js', 'bun.lock'],
    ...config,
    platforms: config.platforms ?? ['ios', 'android'],
    preview: config.preview ?? true,
    appDir: dir,
    repoDir: repo,
    stateDir: join(dir, '.vet'),
  };
}
