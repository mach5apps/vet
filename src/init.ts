// `vet init`: set an app up for vet, and record where it ships. Run it once when the app is made
// (app-factory's new-app does), and again to change the choice. It never asks: flags decide, so an
// agent can drive it, and without one it keeps what the app already says (a phone app, at first).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Target } from './config';

export interface InitChoice {
  /** Ship on the web too (true), or only iOS and Android (false). Undefined keeps the app's choice. */
  web?: boolean;
  /** Keep vet's web preview (true) or run no browser (false). Undefined keeps the app's choice. */
  preview?: boolean;
}

export interface InitResult {
  platforms: Target[];
  preview: boolean;
  /** What changed, file by file, for a person to read. */
  changes: string[];
  /** Said once, for the choice made: what it means for checks. */
  notes: string[];
}

// Top-level keys only (two spaces in): a `platforms` deeper in the config is something else's.
const PLATFORMS_LINE = /^ {2}platforms:\s*\[([^\]]*)\],?[ \t]*\n/m;
const PREVIEW_LINE = /^ {2}preview:\s*(true|false),?[ \t]*\n/m;
const PLATFORMS_COMMENT = /^ {2}\/\/ Where the app ships \(vet init --web \| --no-web\)[^\n]*\n/m;

/** The platforms and preview a vet.config.ts's text sets, if it sets them on a line of their own. */
export function readChoice(text: string): { platforms?: Target[]; preview?: boolean } {
  const p = PLATFORMS_LINE.exec(text);
  const v = PREVIEW_LINE.exec(text);
  return {
    platforms: p ? (p[1].match(/ios|android|web/g) as Target[] | null) ?? [] : undefined,
    preview: v ? v[1] === 'true' : undefined,
  };
}

/** The config's text with `platforms` (and `preview`, when off) set, after `defineConfig({`. */
export function writeChoice(text: string, platforms: Target[], preview: boolean): string {
  const open = /defineConfig\(\{[ \t]*\n/.exec(text);
  if (!open) throw new Error("vet.config.ts doesn't call defineConfig({ ... }) on a line of its own, so vet init can't set platforms. Add them by hand: platforms: ['ios', 'android'].");
  let out = text.replace(PLATFORMS_COMMENT, '').replace(PLATFORMS_LINE, '').replace(PREVIEW_LINE, '');
  const at = out.indexOf(open[0]) + open[0].length;
  const lines = [
    `  // Where the app ships (vet init --web | --no-web). ${platforms.includes('web') ? 'The web too: browser-only checks count.' : "iOS and Android: the browser is vet's preview of the phone app."}\n`,
    `  platforms: [${platforms.map((p) => `'${p}'`).join(', ')}],\n`,
    ...(preview ? [] : ['  preview: false,\n']),
  ];
  out = out.slice(0, at) + lines.join('') + out.slice(at);
  return out;
}

/** The web dev server vet's preview runs on: Expo's, with what cloud containers need. */
const WEB_BLOCK = [
  '  web: {',
  "    command: ['bunx', 'expo', 'start', '--web', '--port', '{port}'],",
  '    port: 8081,',
  "    // EXPO_OFFLINE: cloud containers can't always reach Expo's API, and the dev server doesn't need it.",
  "    env: { EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1' },",
  '  },',
  '  viewport: { width: 390, height: 844 },',
  '',
].join('\n');

const exists = (dir: string, rel: string) => existsSync(join(dir, rel));

/** A first vet.config.ts, from what the app has: its source folder, tsconfig aliases, linter, tests, flows. */
export function starterConfig(dir: string, platforms: Target[], preview: boolean): string {
  const src = exists(dir, 'src') ? 'src' : 'app';
  let aliases = '';
  try {
    const paths = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8')).compilerOptions?.paths ?? {};
    const pairs = Object.entries(paths as Record<string, string[]>)
      .filter(([k, v]) => k.endsWith('/*') && v[0]?.endsWith('/*'))
      .map(([k, v]) => `'${k.slice(0, -1)}': '${v[0].replace(/^\.\//, '').slice(0, -1)}'`);
    if (pairs.length) aliases = `  aliases: { ${pairs.join(', ')} },\n`;
  } catch {}
  const typecheck = exists(dir, 'node_modules/typescript-7/bin/tsc')
    ? "['node_modules/typescript-7/bin/tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', '.vet/tsbuildinfo-7']"
    : "['bunx', 'tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', '.vet/tsbuildinfo']";
  const lint = exists(dir, 'biome.json') ? "  lint: { command: ['bunx', 'biome', 'lint', '--no-errors-on-unmatched'], all: ['.'] },\n" : '';
  const tests = exists(dir, 'test') ? "  tests: { files: ['test/**/*.test.ts'], command: ['bun', 'test'] },\n" : '';
  const home = [`${src}/app/(tabs)/index.tsx`, `${src}/app/index.tsx`].find((f) => exists(dir, f));
  const web = preview ? WEB_BLOCK : '';
  const body = [
    '// How vet checks this app. See https://github.com/mach5apps/vet#readme.',
    "import { defineConfig } from '@mach5apps/vet';",
    '',
    'export default defineConfig({',
    `  sources: ['${src}'],`,
    "  global: ['package.json', 'app.json', 'app.config.ts', 'vet.config.ts', 'tsconfig.json', 'metro.config.js', 'bun.lock', 'biome.json'],",
    '',
  ].join('\n');
  const rest = [
    aliases,
    `  typecheck: ${typecheck},\n`,
    lint,
    tests,
    web,
    '  screens: {\n',
    home ? `    home: { route: '/', file: '${home}' },\n` : '',
    '  },\n',
    "  flows: 'flows',\n",
    '});\n',
  ].join('');
  return writeChoice(body + rest, platforms, preview);
}

/**
 * Sets the app in `dir` up for vet and records the choice. Idempotent: run again, it changes only
 * what the new choice changes. `dry` reports without writing.
 */
export function init(dir: string, choice: InitChoice = {}, dry = false): InitResult {
  if (!exists(dir, 'package.json')) throw new Error(`No package.json in ${dir}: run vet init from the app's directory, or pass --app <dir>.`);
  const changes: string[] = [];
  const save = (rel: string, before: string | undefined, after: string, what: string) => {
    if (before === after) return;
    if (!dry) writeFileSync(join(dir, rel), after);
    changes.push(`${before === undefined ? 'created' : 'updated'} ${rel}: ${what}`);
  };

  const cfgPath = join(dir, 'vet.config.ts');
  const cfgText = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : undefined;
  const had = cfgText ? readChoice(cfgText) : {};
  const web = choice.web ?? had.platforms?.includes('web') ?? false;
  const preview = choice.preview ?? had.preview ?? true;
  if (web && !preview) throw new Error("An app that ships on the web needs vet's web preview to check it: --web and --no-preview don't go together.");
  const platforms: Target[] = web ? ['ios', 'android', 'web'] : ['ios', 'android'];
  const shipsOn = platforms.join(', ');

  if (cfgText === undefined) save('vet.config.ts', undefined, starterConfig(dir, platforms, preview), `ships on ${shipsOn}${preview ? '' : ', no web preview'}`);
  else {
    let next = writeChoice(cfgText, platforms, preview);
    // The preview back on, in a config that never had a web server: Expo's, after the choice.
    if (preview && !/^ {2}web:/m.test(next)) next = next.replace(/^ {2}platforms:[^\n]*\n/m, (l) => l + WEB_BLOCK);
    save('vet.config.ts', cfgText, next, `ships on ${shipsOn}${preview ? '' : ', no web preview'}`);
  }

  // app.json: Expo serves the web only when "web" is in its platforms (or there's no list), and
  // vet's preview needs it served. With no preview, a phone app drops it, so nothing builds for the web.
  if (exists(dir, 'app.json')) {
    const raw = readFileSync(join(dir, 'app.json'), 'utf8');
    const app = JSON.parse(raw);
    const expo = app.expo ?? app;
    const listed: string[] | undefined = expo.platforms;
    if (!preview && !web) expo.platforms = ['ios', 'android'];
    else if (listed && !listed.includes('web')) expo.platforms = [...listed, 'web'];
    save('app.json', raw, `${JSON.stringify(app, null, 2)}\n`, expo.platforms ? `platforms ${JSON.stringify(expo.platforms)}` : 'platforms');
  }

  const pkgRaw = readFileSync(join(dir, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgRaw);
  if (!pkg.scripts?.vet) {
    pkg.scripts = { ...pkg.scripts, vet: 'vet' };
    save('package.json', pkgRaw, `${JSON.stringify(pkg, null, 2)}\n`, 'a "vet" script (bun run vet <verb>)');
  }

  const ignore = exists(dir, '.gitignore') ? readFileSync(join(dir, '.gitignore'), 'utf8') : undefined;
  if (!/^\/?\.vet\/?$/m.test(ignore ?? '')) save('.gitignore', ignore, `${ignore ?? ''}${ignore && !ignore.endsWith('\n') ? '\n' : ''}# vet's screenshots, logs and reports\n.vet/\n`, "ignores .vet/");

  const notes = web
    ? ['Ships on iOS, Android and the web. Screens and flows run in the browser, and browser-only checks (keyboard focus, the HTML document) count.']
    : preview
      ? [
          "Ships on iOS and Android. Screens and flows still run in vet's web preview, the same React Native code drawn by react-native-web in a phone-sized browser: it's the only UI check that runs in seconds, and in a cloud container. Browser-only findings are listed, not failing. Native UI (tabs, sheets, SwiftUI and Compose controls) needs vet device.",
        ]
      : ['Ships on iOS and Android, with no web preview: affected, proof and gate check types, lint and tests; screens and flows run only with vet device ios|android.'];
  return { platforms, preview, changes, notes };
}
