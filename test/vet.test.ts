import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { findConflicts } from '../src/conflicts';
import { planFor } from '../src/plan';
import { parseFlow, parseStep } from '../src/steps';
import { maestroFlow, supportFlows, vetLink } from '../src/maestro';
import { answerServer, handWritten, nativeApp, readJunit } from '../src/device';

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
});

describe('maestro', () => {
  const t = { appId: 'com.x.dev', scheme: 'x', slug: 'x', ready: 'home' };

  test('steps become Maestro commands, after a clean launch', () => {
    const y = maestroFlow('reset', ['open /settings', 'tap reset', 'see "Reset progress?"', 'see status "Feeding"', 'type goal 90'], t);
    expect(y.startsWith('appId: com.x.dev\nname: "reset"\n---\n- runFlow: _vet/launch.yaml\n')).toBe(true);
    expect(y).toContain('openLink: "x://settings"');
    expect(y).toContain('id: "reset"');
    expect(y).toContain('text: ".*Reset progress\\\\?.*"');
    expect(y).toMatch(/id: "status"\n {4}text: "\.\*Feeding\.\*"/);
    expect(y).toContain('- eraseText\n- inputText: "90"');
  });

  test('tap and type scroll their target into view first, as Playwright does', () => {
    const y = maestroFlow('f', ['tap save', 'type note hi'], t);
    expect(y).toContain('- scrollUntilVisible:\n    element:\n      id: "save"\n    timeout: 10000\n- tapOn:\n    id: "save"');
    expect(y).toContain('- scrollUntilVisible:\n    element:\n      id: "note"\n    timeout: 10000\n- tapOn:\n    id: "note"\n- eraseText');
  });

  test('the first open / is the launch itself', () => {
    expect(maestroFlow('f', ['open /', 'tap a'], t)).not.toContain('openLink: "x://"');
    expect(maestroFlow('f', ['tap a', 'open /'], t)).toContain('openLink: "x://"');
  });

  test('clock, state and expect reach the dev build as vet links', () => {
    const y = maestroFlow('f', ['clock +24h', 'clock at 2026-03-02T12:00:00Z', 'state {"prefs":{"devPro":true}}', 'expect streak == 2', 'expect save.days.length >= 1'], { ...t, vetUrl: 'http://127.0.0.1:9999' });
    expect(y).toContain(`openLink: "x://vet/clock?advance=${24 * 3_600_000}"`);
    expect(y).toContain(`openLink: "x://vet/clock?at=${Date.parse('2026-03-02T12:00:00Z')}"`);
    expect(y).toContain(`openLink: "${vetLink('x', 'state', { patch: '{"prefs":{"devPro":true}}' })}"`);
    expect(y).toContain('x://vet/state?patch=%7B%22prefs%22');
    expect(y).toContain('x://vet/expect?id=f.1&path=streak&op=%3D%3D&value=2&to=http%3A%2F%2F127.0.0.1%3A9999');
    expect(y).toContain('x://vet/expect?id=f.2&path=save.days.length&op=%3E%3D&value=1');
    expect(y).toContain('- runScript:\n    file: _vet/expect.js\n    env:\n      EXPECT_ID: "f.2"');
  });

  test('without vet device to answer it, expect says so instead of linking', () => {
    const y = maestroFlow('f', ['expect streak == 2'], t);
    expect(y).not.toContain('vet/expect');
    expect(y).toContain('# expect needs vet device');
  });

  test('reload relaunches keeping the save; hide and show leave and come back', () => {
    const y = maestroFlow('f', ['reload', 'hide', 'show'], t);
    expect(y).toContain('- runFlow: _vet/relaunch.yaml');
    expect(y).toContain('- pressKey: home');
    expect(y).toContain('- launchApp:\n    stopApp: false');
  });

  test('a dev build starts from its dev-client link and waits for the ready id; a release build launches', () => {
    const dev = supportFlows({ ...t, devServer: 'http://localhost:8082' });
    expect(dev['launch.yaml']).toContain('- clearState');
    expect(dev['launch.yaml']).toContain('openLink: "exp+x://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8082&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1"');
    expect(dev['launch.yaml']).toContain('id: "home"');
    expect(dev['relaunch.yaml']).not.toContain('clearState');
    expect(dev['relaunch.yaml']).toContain('exp+x://');
    const release = supportFlows(t);
    expect(release['launch.yaml']).toContain('- launchApp:');
    expect(release['launch.yaml']).not.toContain('exp+x://');
  });

  test('shots compare against a baseline when there is one, record when asked, capture when there is none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-baselines-'));
    mkdirSync(join(dir, 'android'));
    writeFileSync(join(dir, 'android', 'today.png'), '');
    const at = (record: boolean) => ({ ...t, platform: 'android' as const, flowDir: join(dir, 'gen'), baselines: { dir, record, threshold: 95 } });
    const compare = maestroFlow('f', ['shot today', 'shot new-one'], at(false));
    expect(compare).toContain('- assertScreenshot:\n    path: "../android/today.png"\n    thresholdPercentage: 95');
    expect(compare).toContain('- takeScreenshot: "vet-baselines/android/new-one"');
    expect(compare).toContain('no baseline yet for new-one');
    expect(maestroFlow('f', ['shot today'], at(true))).toContain('- takeScreenshot: "vet-baselines/android/today"');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('device', () => {
  test("the app's expect answer reaches the flow's script, whichever comes first", async () => {
    const a = answerServer();
    const url = `http://127.0.0.1:${a.port}/expect/${encodeURIComponent('check-in.1')}`;
    // The script asks first and is held until the app answers.
    const asked = fetch(url).then((r) => r.json());
    await Bun.sleep(50);
    await fetch(url, { method: 'POST', body: JSON.stringify({ ok: false, message: 'expected streak == 2, but it is 1' }) });
    expect(await asked).toEqual({ ok: false, message: 'expected streak == 2, but it is 1' });
    // The app answers first; the script still gets it.
    await fetch(`http://127.0.0.1:${a.port}/expect/x.2`, { method: 'POST', body: '{"ok":true}' });
    expect(await (await fetch(`http://127.0.0.1:${a.port}/expect/x.2`)).json()).toEqual({ ok: true });
    a.stop();
  });

  test("reads Maestro's JUnit report, one result per flow", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="Test Suite" device="emulator-5554" tests="3" failures="1" time="40">
    <testcase id="check-in" name="check-in" classname="check-in" time="12.5" status="SUCCESS"/>
    <testcase id="settings" name="settings" classname="settings" time="20.1" status="ERROR">
      <failure>Element not found: Id matching regex: vet-ok-1 &amp; more</failure>
    </testcase>
    <testcase id="pro" name="pro" classname="pro" time="7" status="SUCCESS">
    </testcase>
  </testsuite>
</testsuites>`;
    expect(readJunit(xml)).toEqual([
      { name: 'check-in', ok: true, ms: 12_500, failure: undefined },
      { name: 'settings', ok: false, ms: 20_100, failure: 'Element not found: Id matching regex: vet-ok-1 & more' },
      { name: 'pro', ok: true, ms: 7000, failure: undefined },
    ]);
  });

  test('hand-written flows skip subflows and the workspace config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-maestro-'));
    for (const f of ['config.yaml', 'flows/a.yaml', 'flows/deep/b.yml', 'subflows/launch.yaml', 'notes.md']) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), '');
    }
    expect(handWritten(dir).map((f) => f.slice(dir.length + 1))).toEqual(['flows/a.yaml', 'flows/deep/b.yml']);
    expect(handWritten(join(dir, 'missing'))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the build to drive comes from app.json, then the config's native.app", async () => {
    const cfg = await loadConfig(resolve(import.meta.dir, 'fixture'));
    expect(await nativeApp(cfg, 'android', false)).toEqual({ appId: 'com.example.fixture', scheme: 'fixture', slug: 'fixture' });
    const dev = { ...cfg, native: { ready: 'x', app: ({ release }: { release: boolean }) => (release ? {} : { appId: 'com.example.fixture.dev' }) } };
    expect((await nativeApp(dev, 'ios', false)).appId).toBe('com.example.fixture.dev');
    expect((await nativeApp(dev, 'ios', true)).appId).toBe('com.example.fixture.ios');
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
