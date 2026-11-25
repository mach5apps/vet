import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { findConflicts } from '../src/conflicts';
import { planFor } from '../src/plan';
import { parseFlow, parseStep, toMaestro } from '../src/steps';

describe('steps', () => {
  test('parse', () => {
    expect(parseStep('tap start')).toEqual({ kind: 'tap', target: { id: 'start' } });
    expect(parseStep('tap "Light the lamp"')).toEqual({ kind: 'tap', target: { text: 'Light the lamp' } });
    expect(parseStep('see status "Feeding the beacon"')).toEqual({ kind: 'see', target: { id: 'status' }, text: 'Feeding the beacon' });
    expect(parseStep('clock +25m')).toEqual({ kind: 'clock', ms: 25 * 60_000 });
    expect(parseStep('clock 11s')).toEqual({ kind: 'clock', ms: 11_000 });
    expect(parseStep('state {"prefs":{"welcomed":true}}')).toEqual({ kind: 'state', patch: { prefs: { welcomed: true } } });
    expect(() => parseStep('jump high')).toThrow(/Unknown step/);
  });

  test('a flow names its screens', () => {
    const f = parseFlow('# a flow\n# screens: beacon, done\nopen /\ntap start\n');
    expect(f.screens).toEqual(['beacon', 'done']);
    expect(f.lines).toEqual(['open /', 'tap start']);
  });

  test('maestro', () => {
    const y = toMaestro('com.x', 'x', ['open /settings', 'tap reset', 'see "Reset progress?"']);
    expect(y).toContain('openLink: "x://settings"');
    expect(y).toContain('id: "reset"');
    expect(y).toContain('text: "Reset progress?"');
  });
});

describe('plan (on a fixture app)', async () => {
  const cfg = await loadConfig(resolve(import.meta.dir, 'fixture'));
  const at = (f: string) => resolve(cfg.appDir, f);

  test('a screen file reaches its screens and the flows that cover them, not the rest', () => {
    const p = planFor(cfg, [at('src/app/settings.tsx')]);
    expect(p.screens.sort()).toEqual(['settings', 'settings-pro']);
    expect(p.flows).toContain('settings-reset');
    expect(p.flows).not.toContain('buy-asks-first');
    expect(p.tests).toEqual([]);
    expect(p.typecheck).toBe(true);
  });

  test('a shared rule reaches its tests and every screen that shows it', () => {
    const p = planFor(cfg, [at('src/state/session.ts')]);
    expect(p.tests.map((t) => t.split('/').pop())).toEqual(['session.check.ts']);
    expect(p.screens).toEqual(['beacon']);
    expect(p.flows).toContain('first-session');
    expect(p.reasons['flow first-session']).toContain('start');
  });

  test('an aliased import reaches its tests', () => {
    const p = planFor(cfg, [at('src/state/items.ts')]);
    expect(p.tests.map((t) => t.split('/').pop())).toEqual(['items.check.ts']);
  });

  test('a layout reaches every screen it wraps', () => {
    const p = planFor(cfg, [at('src/app/(tabs)/_layout.tsx')]);
    expect(p.screens.sort()).toEqual(['beacon', 'stats', 'workshop']);
  });

  test('a flow with no screens header runs when a file drawing its test ids changes', () => {
    const shop = planFor(cfg, [at('src/app/(tabs)/workshop.tsx')]);
    expect(shop.flows).toContain('buy-asks-first');
    expect(shop.reasons['flow buy-asks-first']).toContain('workshop.tsx');
    const stats = planFor(cfg, [at('src/app/(tabs)/stats.tsx')]);
    expect(stats.flows).not.toContain('buy-asks-first');
  });

  test('a changed flow runs itself', () => {
    const p = planFor(cfg, [at('flows/buy-asks-first.flow')]);
    expect(p.flows).toEqual(['buy-asks-first']);
  });

  test('a global file runs everything', () => {
    const p = planFor(cfg, [at('package.json')]);
    expect(p.everything).toBe(true);
    expect(p.screens.length).toBe(Object.keys(cfg.screens).length);
  });

  test('a file outside the app runs nothing', () => {
    const p = planFor(cfg, [at('README.md')]);
    expect(p.typecheck || p.tests.length + p.screens.length + p.flows.length > 0).toBe(false);
  });
});

describe('the bin', () => {
  test('runs from its own directory and prints help', () => {
    const r = Bun.spawnSync(['bun', resolve(import.meta.dir, '../bin/vet.ts'), 'help'], { cwd: '/' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain('vet affected');
  });
});

describe('merge conflicts', () => {
  const bin = resolve(import.meta.dir, '../bin/vet.ts');
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const sh = (cwd: string, ...cmd: string[]) => Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  /** A throwaway repo holding a bare app with one committed source file. */
  const repo = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-conflict-'));
    made.push(dir);
    const all: Record<string, string> = {
      'vet.config.ts': "export default { sources: ['src'], web: { command: ['true'], port: 0 }, screens: {} };\n",
      '.gitignore': '.vet/\nignored/\n',
      'src/app/index.tsx': 'export const x = 1;\n',
      ...files,
    };
    for (const [f, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    sh(dir, 'git', 'init', '-q', '-b', 'main');
    sh(dir, 'git', 'add', '-A');
    sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
    return dir;
  };
  const vet = (cwd: string, ...args: string[]) => {
    const r = sh(cwd, 'bun', bin, ...args);
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  };
  const marked = '<<<<<<< HEAD\nexport const a = 1;\n=======\nexport const a = 2;\n>>>>>>> main\n';

  test('a committed conflict marker fails the gate, naming the file', () => {
    const dir = repo({ 'src/app/_layout.tsx': marked });
    const r = vet(dir, 'gate');
    expect(r.code).toBe(1);
    expect(r.out).toContain('src/app/_layout.tsx:1');
    expect(r.out).toContain('src/app/_layout.tsx:5');
    expect(r.out).toContain('FAIL gate');
  });

  test('affected and proof fail on it too, and --json says where', () => {
    const dir = repo({ 'src/state/session.ts': marked });
    expect(vet(dir, 'affected').code).toBe(1);
    expect(vet(dir, 'proof').code).toBe(1);
    const r = vet(dir, 'gate', '--json');
    expect(JSON.parse(r.out).conflicts.markers).toEqual(['src/state/session.ts:1', 'src/state/session.ts:5']);
  });

  test('a clean tree passes the gate', () => {
    const dir = repo({ 'docs/notes.md': 'a line with <<<<<<< in it\n=======\n' });
    writeFileSync(join(dir, 'ignored.txt'), '');
    mkdirSync(join(dir, 'ignored'));
    writeFileSync(join(dir, 'ignored/stale.ts'), marked);
    const r = vet(dir, 'gate');
    expect(r.out).toContain('PASS gate');
    expect(r.code).toBe(0);
  });

  test('an untracked file with markers counts', () => {
    const dir = repo({});
    writeFileSync(join(dir, 'src/new.ts'), marked);
    expect(findConflicts(dir).markers).toEqual(['new.ts:1', 'new.ts:5'].map((f) => `src/${f}`));
  });

  test('a merge left unresolved is found both as unmerged and by its markers', () => {
    const dir = repo({});
    const commit = (msg: string) => sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', msg);
    sh(dir, 'git', 'checkout', '-qb', 'other');
    writeFileSync(join(dir, 'src/app/index.tsx'), 'export const x = 2;\n');
    commit('other');
    sh(dir, 'git', 'checkout', '-q', 'main');
    writeFileSync(join(dir, 'src/app/index.tsx'), 'export const x = 3;\n');
    commit('main');
    sh(dir, 'git', 'merge', '-q', 'other');
    const c = findConflicts(dir);
    expect(c.unmerged).toEqual(['src/app/index.tsx']);
    expect(c.markers.map((m) => m.split(':')[0])).toEqual(['src/app/index.tsx', 'src/app/index.tsx']);
    const r = vet(dir, 'gate');
    expect(r.code).toBe(1);
    expect(r.out).toContain('unmerged in git: src/app/index.tsx');
  });

  test('only the app is searched when it sits inside a larger repo', () => {
    const dir = repo({ 'other/broken.ts': marked });
    expect(findConflicts(dir, join(dir, 'src'))).toEqual({ unmerged: [], markers: [] });
  });
});

describe('running jobs', async () => {
  const { jobs, runAll } = await import('../src/run');
  const cfg = { allow: [] } as unknown as Parameters<typeof runAll>[0];
  const job = (name: string, outcomes: boolean[]) => {
    let n = 0;
    return { name, runs: () => n, async run() { const ok = outcomes[n++] ?? false; if (!ok) throw new Error(`${name} failed (run ${n})`); return { ok, findings: [] }; } };
  };

  test('a job that fails then passes alone passes as flaky, keeping the first failure', async () => {
    const j = job('flow a', [false, true]);
    const [r] = await runAll(cfg, [j], { retry: true });
    expect(r.ok).toBe(true);
    expect(r.flaky).toBe('flow a failed (run 1)');
    expect(j.runs()).toBe(2);
  });

  test('a job that fails twice fails, with the first failure', async () => {
    const [r] = await runAll(cfg, [job('flow b', [false, false])], { retry: true });
    expect(r.ok).toBe(false);
    expect(r.output).toBe('flow b failed (run 1)');
    expect(r.flaky).toBeUndefined();
  });

  test('without retry a failure stands, and a pass runs once', async () => {
    const pass = job('flow c', [true]);
    const [f, p] = await runAll(cfg, [job('flow d', [false, true]), pass]);
    expect(f.ok).toBe(false);
    expect(p.ok).toBe(true);
    expect(pass.runs()).toBe(1);
  });

  test('at least one job at a time, whatever the machine', () => {
    expect(jobs(0)).toBe(1);
    expect(jobs(3)).toBe(3);
    expect(jobs()).toBeGreaterThanOrEqual(1);
  });
});
