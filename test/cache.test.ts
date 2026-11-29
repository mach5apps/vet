// The result cache (cache.ts): a pass is reused only while everything it read is the same.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Cache } from '../src/cache';
import { loadConfig } from '../src/config';
import type { Result } from '../src/run';

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const sh = (cwd: string, ...cmd: string[]) => Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
const write = (dir: string, f: string, text: string) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true });
  writeFileSync(join(dir, f), text);
};

/** A small app in its own git repo, with a node_modules file its bundle could hold. */
async function app() {
  const dir = mkdtempSync(join(tmpdir(), 'vet-cache-'));
  made.push(dir);
  const files: Record<string, string> = {
    'vet.config.ts': "export default { sources: ['src'], web: { command: ['true'], port: 0 }, screens: { home: { route: '/', file: 'src/app/index.tsx' } } };\n",
    'package.json': '{}\n',
    '.gitignore': 'node_modules\n.vet\n',
    'README.md': '# app\n',
    'src/app/index.tsx': 'export default () => null;\n',
    'src/ui/kit.tsx': 'export const k = 1;\n',
    'test/a.test.ts': 'console.log(1);\n',
    'node_modules/lib/index.js': 'module.exports = 1;\n',
  };
  for (const [f, text] of Object.entries(files)) write(dir, f, text);
  sh(dir, 'git', 'init', '-q', '-b', 'main');
  sh(dir, 'git', 'add', '.');
  sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'app');
  const cfg = await loadConfig(dir);
  return { dir, cfg, cache: () => new Cache(cfg) };
}

const pass = (over: Partial<Result> = {}): Result => ({ name: 'x', ok: true, ms: 1200, findings: [], failing: 0, ...over });
const MODULES = ['src/app/index.tsx', 'src/ui/kit.tsx', 'node_modules/lib/index.js', '\0shim:lib/index.js', 'src/app?ctx=abc'];
const CODE = /\.(t|j)sx?$|\.json$/;

describe('cache: commands', () => {
  test('the same files hit; an edit misses; undoing it hits again', async () => {
    const { dir, cache } = await app();
    let c = cache();
    const k1 = c.commandKey(['tsc'], CODE);
    c.put('typecheck', k1, pass());
    c.save();
    c = cache();
    expect(c.commandKey(['tsc'], CODE)).toBe(k1);
    expect(c.get('typecheck', k1)).toBeDefined();

    write(dir, 'src/ui/kit.tsx', 'export const k = 2;\n');
    c = cache();
    const k2 = c.commandKey(['tsc'], CODE);
    expect(k2).not.toBe(k1);
    expect(c.get('typecheck', k2)).toBeUndefined();
    c.put('typecheck', k2, pass());
    c.save();

    write(dir, 'src/ui/kit.tsx', 'export const k = 1;\n');
    c = cache();
    expect(c.commandKey(['tsc'], CODE)).toBe(k1);
    expect(c.get('typecheck', k1)).toBeDefined();
  });

  test('a file the filter leaves out (a README) does not change a type check key; a new untracked file does', async () => {
    const { dir, cache } = await app();
    const k1 = cache().commandKey(['tsc'], CODE);
    write(dir, 'README.md', '# changed\n');
    expect(cache().commandKey(['tsc'], CODE)).toBe(k1);
    write(dir, 'src/ui/new.tsx', 'export const n = 1;\n');
    expect(cache().commandKey(['tsc'], CODE)).not.toBe(k1);
  });

  test('a failure, a flaky pass and a skipped check are never kept', async () => {
    const { cache } = await app();
    const c = cache();
    const k = c.commandKey(['tsc']);
    expect(c.put('a', k, pass({ ok: false, failing: 1 }))).toBe(false);
    expect(c.put('b', k, pass({ flaky: 'timed out' }))).toBe(false);
    expect(c.put('c', k, pass({ skipped: 'no preview' }))).toBe(false);
    for (const n of ['a', 'b', 'c']) expect(c.get(n, k)).toBeUndefined();
  });

  test('a file edited while the check ran is not recorded as passing', async () => {
    const { dir, cache } = await app();
    const c = cache();
    const k = c.commandKey(['tsc'], CODE);
    write(dir, 'src/ui/kit.tsx', 'export const k = 3;\n');
    c.refresh();
    expect(c.put('typecheck', k, pass())).toBe(false);
    expect(c.put('screen home', c.browserKey({ screen: 'home' }, 'dev'), pass(), { trust: 'fresh', modules: MODULES })).toBe(false);
  });

  test('--no-cache reads nothing, but keeps new passes', async () => {
    const { cfg, cache } = await app();
    const c = cache();
    const k = c.commandKey(['tsc']);
    c.put('typecheck', k, pass());
    c.save();
    expect(new Cache(cfg, false).get('typecheck', k)).toBeUndefined();
    expect(cache().get('typecheck', k)).toBeDefined();
  });
});

describe('cache: screens and flows', () => {
  test("keyed on the modules the bundle held: an edit to any of them, node_modules included, misses", async () => {
    const { dir, cache } = await app();
    let c = cache();
    const key = c.browserKey({ screen: 'home' }, 'dev');
    c.put('screen home', key, pass(), { trust: 'fresh', modules: MODULES });
    c.save();
    expect(cache().get('screen home', key)).toBeDefined();

    // Not in the bundle: no change.
    write(dir, 'README.md', '# docs\n');
    write(dir, 'test/a.test.ts', 'console.log(2);\n');
    c = cache();
    expect(c.browserKey({ screen: 'home' }, 'dev')).toBe(key);
    expect(c.get('screen home', key)).toBeDefined();

    write(dir, 'node_modules/lib/index.js', 'module.exports = 2;\n');
    expect(cache().get('screen home', key)).toBeUndefined();
    write(dir, 'node_modules/lib/index.js', 'module.exports = 1;\n');
    expect(cache().get('screen home', key)).toBeDefined();
    write(dir, 'src/ui/kit.tsx', 'export const k = 9;\n');
    expect(cache().get('screen home', key)).toBeUndefined();
  });

  test('a file added under sources, a global file, or the job itself changing gives a new key', async () => {
    const { dir, cache } = await app();
    const key = cache().browserKey({ screen: 'home', steps: ['see a'] }, 'dev');
    expect(cache().browserKey({ screen: 'home', steps: ['see b'] }, 'dev')).not.toBe(key);
    expect(cache().browserKey({ screen: 'home', steps: ['see a'] }, 'built')).not.toBe(key);
    write(dir, 'package.json', '{"name":"x"}\n');
    const k2 = cache().browserKey({ screen: 'home', steps: ['see a'] }, 'dev');
    expect(k2).not.toBe(key);
    write(dir, 'src/app/new.tsx', 'export default () => null;\n');
    expect(cache().browserKey({ screen: 'home', steps: ['see a'] }, 'dev')).not.toBe(k2);
  });

  test('without the module list (a production bundle), every file in the app is the key', async () => {
    const { dir, cache } = await app();
    const c = cache();
    const key = c.browserKey({ screen: 'home' }, 'built');
    c.put('screen home', key, pass(), { trust: 'fresh', modules: undefined });
    c.save();
    expect(cache().get('screen home', key)).toBeDefined();
    write(dir, 'README.md', '# docs\n');
    expect(cache().get('screen home', key)).toBeUndefined();
  });

  test('the gate takes only passes seen on a fresh server', async () => {
    const { cache } = await app();
    const c = cache();
    const key = c.browserKey({ screen: 'home' }, 'dev');
    c.put('screen home', key, pass(), { trust: 'warm', modules: MODULES });
    expect(c.get('screen home', key)).toBeDefined();
    expect(c.get('screen home', key, { fresh: true })).toBeUndefined();
    c.put('screen home', key, pass(), { trust: 'fresh', modules: MODULES });
    expect(c.get('screen home', key, { fresh: true })).toBeDefined();
  });

  test('a cached pass gives its screenshots back', async () => {
    const { dir, cfg, cache } = await app();
    const shot = join(dir, '.vet/shots/home.png');
    write(dir, '.vet/shots/home.png', 'png bytes');
    const c = cache();
    const key = c.browserKey({ screen: 'home' }, 'dev');
    c.put('screen home', key, pass({ shots: [shot] }), { trust: 'fresh', modules: MODULES });
    c.save();
    rmSync(join(cfg.stateDir, 'shots'), { recursive: true });
    const again = cache();
    const hit = again.get('screen home', key)!;
    expect(again.restoreShots(hit)).toEqual([shot]);
    expect(await Bun.file(shot).text()).toBe('png bytes');
  });

  test('an old pass is not used', async () => {
    const { cache } = await app();
    const c = cache();
    const key = c.commandKey(['tsc']);
    c.put('typecheck', key, pass());
    c.save();
    process.env.VET_CACHE_HOURS = '0.000001';
    await Bun.sleep(20);
    try {
      expect(cache().get('typecheck', key)).toBeUndefined();
    } finally {
      delete process.env.VET_CACHE_HOURS;
    }
  });
});
