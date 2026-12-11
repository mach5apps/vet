import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { init } from '../src/init';
import { findConflicts } from '../src/conflicts';
import { planFor, planFromGit } from '../src/plan';
import { parseFlow, parseStep } from '../src/steps';
import { flowJob } from '../src/screens';
import { maestroFlow, supportFlows, vetLink } from '../src/maestro';
import { answerServer, deviceFlows, deviceRun, DeviceSetupError, handWritten, nativeApp, readJunit, stalledResults } from '../src/device';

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

  test('a flow may say where it runs (vet#38)', () => {
    expect(parseFlow('# platforms: web\nopen /\n').platforms).toEqual(['web']);
    expect(parseFlow('# platforms: web, Android\nopen /\n').platforms).toEqual(['web', 'android']);
    expect(parseFlow('open /\n').platforms).toBeUndefined();
  });
});

describe('maestro', () => {
  const t = { appId: 'com.x.dev', scheme: 'x', slug: 'x', ready: 'home' };

  test('steps become Maestro commands, after a clean launch', () => {
    const y = maestroFlow('reset', ['open /settings', 'tap reset', 'see "Reset progress?"', 'see status "Feeding"', 'type goal 90'], t);
    expect(y.startsWith('appId: com.x.dev\nname: "reset"\n---\n- runFlow: _vet/launch.yaml\n')).toBe(true);
    expect(y).toContain('openLink: "x://settings"');
    expect(y).toContain('id: "reset"');
    expect(y).toContain('text: "(?s).*Reset progress\\\\?.*"');
    expect(y).toContain('- eraseText:\n    charactersToErase: 500\n- inputText: "90"');
  });

  test('swipe <target> <way>: reached, then swiped from the element', () => {
    const y = maestroFlow('f', ['swipe row-0 left'], t);
    expect(y).toContain('- scrollUntilVisible:\n    element:\n      id: "row-0"\n    timeout: 60000\n- swipe:\n    from:\n      id: "row-0"\n    direction: LEFT');
    expect(() => maestroFlow('f', ['swipe row-0 sideways'], t)).toThrow('swipe takes a target and a way');
  });

  test('see <id> "text" passes when the text is on the element or on one of its children', () => {
    const y = maestroFlow('f', ['see place-visit-0 "Ask for it spicy."'], t);
    // The element's own text first, a check that returns as soon as it's true (vet#34: a check that
    // waits for it to go away cost ~7 s, and a message gone by then failed); a child's after.
    expect(y).toContain(
      [
        '- runFlow:',
        '    when:',
        '      visible:',
        '        id: "place-visit-0"',
        '        text: "(?s).*Ask for it spicy\\\\..*"',
        '    commands:',
        '      - evalScript: ${output.vetSaw = true}',
        '- runFlow:',
        '    when:',
        '      true: ${!output.vetSaw}',
        '    commands:',
        '      - assertVisible:',
        '          id: "place-visit-0"',
        '          containsDescendants:',
        '            - text: "(?s).*Ask for it spicy\\\\..*"',
        '- evalScript: ${output.vetSaw = false}',
      ].join('\n'),
    );
    expect(y).not.toContain('notVisible');
    // Without text, or by text alone, it is one assertion as before.
    expect(maestroFlow('f', ['see place-visit-0'], t)).toContain('- assertVisible:\n    id: "place-visit-0"\n');
  });

  test('on a device, see and the other checks scroll to their element first, as tap does', () => {
    const scrollTo = (id: string) =>
      `- extendedWaitUntil:\n    visible:\n      id: "${id}"\n    timeout: 3000\n    optional: true\n- scrollUntilVisible:\n    element:\n      id: "${id}"\n    timeout: 60000\n`;
    for (const step of ['see far', 'see far "Hi"', 'label far "Hi"', 'enabled far', 'disabled far', 'checked far', 'unchecked far']) {
      const y = maestroFlow('f', [step], t);
      expect(y).toContain(`# ${step}\n${scrollTo('far')}`);
    }
    // gone doesn't: scrolling can't show what isn't there.
    expect(maestroFlow('f', ['gone far'], t)).not.toContain('scrollUntilVisible');
    expect(maestroFlow('f', ['see "Saved"'], t)).toContain('- assertVisible:\n    text: "(?s).*Saved.*"\n');
  });

  test('before scrolling, a step waits a moment for its target where it is: a screen still opening is not scrolled past it', () => {
    expect(maestroFlow('f', ['tap menu'], t)).toContain(
      '# tap menu\n- extendedWaitUntil:\n    visible:\n      id: "menu"\n    timeout: 3000\n    optional: true\n- scrollUntilVisible:\n    element:\n      id: "menu"\n    timeout: 60000\n- tapOn:',
    );
  });

  test('type erases from the end of the field, wherever the tap put the cursor (vet device)', () => {
    const y = maestroFlow('f', ['type note hi'], { ...t, vetUrl: 'http://127.0.0.1:9999' });
    expect(y).toContain(
      '- tapOn:\n    id: "note"\n- runFlow:\n    when:\n      platform: Android\n    commands:\n      - runScript: _vet/field-end.js\n- eraseText:\n    charactersToErase: 500\n',
    );
    expect(maestroFlow('f', ['type note hi'], t)).not.toContain('field-end');
  });

  test('tap and type scroll their target into view first, as Playwright does', () => {
    const y = maestroFlow('f', ['tap save', 'type note hi'], t);
    expect(y).toContain('- scrollUntilVisible:\n    element:\n      id: "save"\n    timeout: 60000\n- tapOn:\n    id: "save"');
    expect(y).toContain('- scrollUntilVisible:\n    element:\n      id: "note"\n    timeout: 60000\n- tapOn:\n    id: "note"\n- eraseText:\n    charactersToErase: 500');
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

  test("every link a flow opens is followed by accepting iOS's \"Open in\" alert", () => {
    const y = maestroFlow('f', ['open /', 'state {"a":1}', 'open /settings'], t);
    const links = y.split('\n').filter((l) => l.startsWith('- openLink:')).length;
    expect(links).toBe(2);
    expect(y.match(/- openLink: [^\n]+\n- runFlow:\n {4}when:\n {6}platform: iOS\n {6}visible: 'Open in \.\*'\n {4}commands:\n {6}- tapOn: 'Open'/g)?.length).toBe(2);
  });

  test('reload comes back to the route the flow last opened, as a page reload does (vet#16)', () => {
    const y = maestroFlow('f', ['open /place/g:kin', 'tap edit', 'reload', 'see note'], t);
    expect(y).toContain('# reload\n- runFlow: _vet/relaunch.yaml\n- openLink: "x://place/g:kin"\n');
    // Never opened, or opened at the first screen: the relaunch is already there.
    expect(maestroFlow('f', ['tap a', 'reload'], t).split('# reload\n')[1]).toBe('- runFlow: _vet/relaunch.yaml\n');
    expect(maestroFlow('f', ['open /settings', 'open /', 'reload'], t).split('# reload\n')[1]).toBe('- runFlow: _vet/relaunch.yaml\n');
  });

  test('after typing, a step that scrolls has vet device put the keyboard away first (vet#35)', () => {
    const at = { ...t, vetUrl: 'http://127.0.0.1:9999' };
    const hide = ['- runFlow:', '    when:', '      platform: Android', '    commands:', '      - runScript: _vet/keyboard.js', '- extendedWaitUntil:'].join('\n');
    const y = maestroFlow('f', ['tap a', 'type note hi', 'tap save', 'open /x', 'tap b'], at);
    expect(y.split(hide).length).toBe(2);
    expect(y).toContain(`# tap save\n${hide}`);
    // Before any typing, and after a new screen opens, there's no keyboard to put away.
    expect(y).toContain('# tap a\n- extendedWaitUntil:');
    expect(y).toContain('# tap b\n- extendedWaitUntil:');
    // Never Maestro's hideKeyboard: it presses Back, which leaves the screen.
    expect(y).not.toContain('hideKeyboard');
    // Without vet device to do it, nothing.
    expect(maestroFlow('f', ['type note hi', 'tap save'], t)).not.toContain('keyboard.js');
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
    // Android 17: clearState revokes local network, and the dev launcher would ask over the app.
    expect(dev['launch.yaml']).toContain('      platform: Android\n    commands:\n      - setPermissions:\n          permissions:\n            android.permission.ACCESS_LOCAL_NETWORK: allow');
    expect(dev['launch.yaml'].indexOf('setPermissions')).toBeGreaterThan(dev['launch.yaml'].indexOf('clearState'));
    expect(dev['launch.yaml'].indexOf('setPermissions')).toBeLessThan(dev['launch.yaml'].indexOf('openLink'));
    // iOS 26 asks "Open in “App”?" on every custom-scheme link: tapped Open right after the link.
    const accept = "      runFlow:\n          when:\n            platform: iOS\n            visible: 'Open in .*'\n          commands:\n            - tapOn: 'Open'";
    expect(dev['launch.yaml']).toContain(`openLink: "exp+x://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8082&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1"\n      -${accept.slice(5)}`);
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

  test('a flow for phones only is skipped in the browser, before any page opens (vet#38)', async () => {
    const job = flowJob({} as Parameters<typeof flowJob>[0], async () => { throw new Error('no page should open'); }, 'pins', '# platforms: android, ios\nopen /\n');
    expect(await job.run()).toMatchObject({ ok: true, skipped: expect.stringContaining('android, ios') });
  });

  test("a flow marked for other platforms is left out of a device run, and said so (vet#38)", () => {
    const all = { a: 'open /\n', web: '# platforms: web\nopen /\n', both: '# platforms: web, android\nopen /\n' };
    expect(deviceFlows(all, [], 'android')).toEqual({ names: ['a', 'both'], left: ['web'] });
    expect(deviceFlows(all, [], 'ios')).toEqual({ names: ['a'], left: ['web', 'both'] });
    // Asked for by name: still left out, not an error.
    expect(deviceFlows(all, ['web', 'a'], 'android')).toEqual({ names: ['a'], left: ['web'] });
    expect(() => deviceFlows(all, ['nope'], 'android')).toThrow('No flow "nope"');
  });

  test('puts the keyboard away for a flow about to scroll, and says whether it was up (vet#35)', async () => {
    let up = true;
    let ends = 0;
    const a = answerServer({
      hideKeyboard: () => {
        const was = up;
        up = false;
        return was;
      },
      fieldEnd: () => {
        ends++;
      },
    });
    const hide = async (port: number) => (await fetch(`http://127.0.0.1:${port}/keyboard/hide`, { method: 'POST' })).json();
    expect(await hide(a.port)).toEqual({ hidden: true });
    expect(await hide(a.port)).toEqual({ hidden: false });
    await fetch(`http://127.0.0.1:${a.port}/field/end`, { method: 'POST' });
    expect(ends).toBe(1);
    a.stop();
    // A device vet can't do it on (iOS): nothing.
    const b = answerServer();
    expect(await hide(b.port)).toEqual({ hidden: false });
    b.stop();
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

describe('device runs against a fake adb and Maestro', () => {
  const made: string[] = [];
  const saved = { ...process.env };
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
    process.env = saved;
  });
  /**
   * An app with one flow, and fakes on PATH: `adb` logs each call (and hangs with FAKE_ADB_HANG),
   * `maestro` prints FAKE_MAESTRO_OUT, sleeps FAKE_MAESTRO_SLEEP seconds and fails, `java` is 17.
   */
  const rig = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-device-'));
    made.push(dir);
    const bin = join(dir, 'bin');
    const files: Record<string, string> = {
      'vet.config.ts': "export default { sources: ['src'], web: { command: ['true'], port: 0 }, screens: {}, flows: 'flows', native: { ready: 'home', fingerprint: false, reverse: [54321] } };\n",
      'app.json': '{"expo":{"slug":"fake","scheme":"fake","android":{"package":"com.example.fake"}}}\n',
      'flows/a.flow': 'open /\nsee home\n',
      'flows/b.flow': 'open /\nsee home\n',
      'bin/adb': `#!/bin/sh
echo "$*" >> "${dir}/adb.log"
if [ -n "$FAKE_ADB_HANG" ] && [ "$1" != "nodaemon" ]; then sleep 30; fi
case "$*" in
  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;
  *getprop*) echo 1 ;;
esac
exit 0
`,
      'bin/maestro': `#!/bin/sh
printf '%b' "$FAKE_MAESTRO_OUT"
sleep "\${FAKE_MAESTRO_SLEEP:-0}"
exit 1
`,
      'bin/java': '#!/bin/sh\necho \'openjdk version "17.0.2"\' >&2\n',
    };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text, { mode: 0o755 });
    }
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.JAVA_HOME = '';
    const cfg = await loadConfig(dir);
    const log: string[] = [];
    const run = () => deviceRun(cfg, { platform: 'android', flows: [], release: true, log: (x) => log.push(x) });
    const adbCalls = () => (existsSync(join(dir, 'adb.log')) ? readFileSync(join(dir, 'adb.log'), 'utf8') : '');
    return { run, adbCalls, log };
  };

  test('after a failing run the app is closed and every forward removed', async () => {
    const { run, adbCalls } = await rig();
    delete process.env.FAKE_ADB_HANG;
    process.env.FAKE_MAESTRO_OUT = '[Failed] a (1s)\n';
    process.env.FAKE_MAESTRO_SLEEP = '0';
    const results = await run();
    expect(results.every((r) => r.ok)).toBe(false);
    const calls = adbCalls();
    const forwards = [...calls.matchAll(/-s emulator-5554 reverse tcp:(\d+) tcp:\1/g)].map((m) => m[1]);
    expect(forwards).toContain('54321');
    expect(forwards.length).toBe(2);
    for (const p of forwards) expect(calls).toContain(`-s emulator-5554 reverse --remove tcp:${p}`);
    expect(calls).toContain('-s emulator-5554 shell am force-stop com.example.fake');
    // The teardown comes last.
    expect(calls.trim().split('\n').pop()).toContain('reverse --remove');
  }, 20_000);

  test('a hung adb fails the run within its time limit, saying what to do', async () => {
    const { run } = await rig();
    process.env.FAKE_ADB_HANG = '1';
    process.env.VET_ADB_TIMEOUT_MS = '500';
    const t = Date.now();
    const err = await run().then(() => undefined, (e: Error) => e);
    delete process.env.FAKE_ADB_HANG;
    delete process.env.VET_ADB_TIMEOUT_MS;
    expect(err).toBeInstanceOf(DeviceSetupError);
    expect(err?.message).toContain("adb didn't answer");
    expect(err?.message).toContain('adb kill-server');
    expect(Date.now() - t).toBeLessThan(10_000);
  }, 20_000);

  test('Maestro gone quiet is stopped, naming the flow it was on, and the device is still torn down', async () => {
    const { run, adbCalls } = await rig();
    delete process.env.FAKE_ADB_HANG;
    process.env.FAKE_MAESTRO_OUT = '[Passed] a (3s)\n';
    process.env.FAKE_MAESTRO_SLEEP = '30';
    process.env.VET_MAESTRO_IDLE_MS = '1000';
    const t = Date.now();
    const results = await run();
    delete process.env.VET_MAESTRO_IDLE_MS;
    expect(Date.now() - t).toBeLessThan(10_000);
    expect(results.map((r) => [r.name, r.ok])).toEqual([['device android a', true], ['device android b', false]]);
    expect(results[1].output).toContain('printed nothing for 1 s on flow b');
    expect(adbCalls()).toContain('shell am force-stop com.example.fake');
  }, 20_000);
});

describe('stalled runs', () => {
  test('the flows Maestro finished keep their results; the one it was on fails; the rest are named', () => {
    const r = stalledResults('ios', ['a', 'b', 'c', 'd'], '[Passed] a (2s)\n[Failed] b (9s) (Element not found)\n', 300_000, '/x/maestro.log');
    expect(r.map((x) => [x.name, x.ok])).toEqual([['device ios a', true], ['device ios b', false], ['device ios c', false]]);
    expect(r[2].output).toContain('printed nothing for 5 min on flow c');
    expect(r[2].output).toContain('Not run: d.');
  });
});

describe('plan (on a fixture app)', async () => {
  const cfg = await loadConfig(resolve(import.meta.dir, 'fixture'));
  const at = (f: string) => resolve(cfg.appDir, f);

  test('a screen file reaches its screens and the flows that cover them, not the rest', async () => {
    const p = await planFor(cfg, [at('src/app/settings.tsx')]);
    expect(p.screens.sort()).toEqual(['settings', 'settings-pro']);
    expect(p.flows).toContain('settings-reset');
    expect(p.flows).not.toContain('buy-asks-first');
    expect(p.tests).toEqual([]);
    expect(p.typecheck).toBe(true);
  });

  test('a shared rule reaches its tests and every screen that shows it', async () => {
    const p = await planFor(cfg, [at('src/state/session.ts')]);
    expect(p.tests.map((t) => t.split('/').pop())).toEqual(['session.check.ts']);
    expect(p.screens).toEqual(['beacon']);
    expect(p.flows).toContain('first-session');
    expect(p.reasons['flow first-session']).toContain('start');
  });

  test('an aliased import reaches its tests', async () => {
    const p = await planFor(cfg, [at('src/state/items.ts')]);
    expect(p.tests.map((t) => t.split('/').pop())).toEqual(['items.check.ts']);
  });

  test('a layout reaches every screen it wraps', async () => {
    const p = await planFor(cfg, [at('src/app/(tabs)/_layout.tsx')]);
    expect(p.screens.sort()).toEqual(['beacon', 'stats', 'workshop']);
  });

  test('a flow with no screens header runs when a file drawing its test ids changes', async () => {
    const shop = await planFor(cfg, [at('src/app/(tabs)/workshop.tsx')]);
    expect(shop.flows).toContain('buy-asks-first');
    expect(shop.reasons['flow buy-asks-first']).toContain('workshop.tsx');
    const stats = await planFor(cfg, [at('src/app/(tabs)/stats.tsx')]);
    expect(stats.flows).not.toContain('buy-asks-first');
  });

  test('a changed flow runs itself', async () => {
    const p = await planFor(cfg, [at('flows/buy-asks-first.flow')]);
    expect(p.flows).toEqual(['buy-asks-first']);
  });

  test('a global file runs everything', async () => {
    const p = await planFor(cfg, [at('package.json')]);
    expect(p.everything).toBe(true);
    expect(p.screens.length).toBe(Object.keys(cfg.screens).length);
  });

  test('a file outside the app runs nothing', async () => {
    const p = await planFor(cfg, [at('README.md')]);
    expect(p.typecheck || p.tests.length + p.screens.length + p.flows.length > 0).toBe(false);
  });
});

describe('plan: files vet.config.ts imports (shared fixtures)', () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const sh = (cwd: string, ...cmd: string[]) => Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const config = (global: string[]) => `import { journal, social } from './test/fixtures';
const lived = 'state ' + JSON.stringify({ journal });
export default {
  sources: ['src'],
  global: ${JSON.stringify(global)},
  tests: { files: ['test/**/*.test.ts'], command: ['bun', 'test'] },
  web: { command: ['true'], port: 0 },
  screens: {
    journal: { route: '/', file: 'src/app/index.tsx', steps: [lived, 'see ranked-1'] },
    friends: { route: '/friends', file: 'src/app/friends.tsx', steps: ['state ' + JSON.stringify({ social }), 'see feed-0'] },
    settings: { route: '/settings', file: 'src/app/settings.tsx', steps: ['see settings-reset'] },
  },
  flows: 'flows',
};
`;
  /** A repo whose config builds screen steps from test/fixtures.ts, with one commit. */
  const app = async (global: string[] = ['package.json', 'vet.config.ts']) => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-fixtures-'));
    made.push(dir);
    const files: Record<string, string> = {
      'vet.config.ts': config(global),
      'package.json': '{}\n',
      'test/fixtures.ts': "export const journal = { places: 3 };\nexport const social = { friends: ['priya'] };\n",
      'test/journal.test.ts': "import { journal } from './fixtures';\nconsole.log(journal);\n",
      'test/other.test.ts': 'console.log(1);\n',
      'src/app/index.tsx': 'export default () => null;\n',
      'src/app/friends.tsx': 'export default () => null;\n',
      'src/app/settings.tsx': 'export default () => null;\n',
      'flows/journal.flow': '# screens: journal\nopen /\nsee ranked-1\n',
      'flows/friends.flow': '# screens: friends\nopen /friends\nsee feed-0\n',
      'flows/settings.flow': '# screens: settings\nopen /settings\n',
    };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    sh(dir, 'git', 'init', '-q', '-b', 'main');
    sh(dir, 'git', 'add', '.');
    sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'app');
    return dir;
  };
  /** The fixtures changed, then the config loaded, as a vet run after the change would. */
  const change = async (dir: string, text: string) => {
    writeFileSync(join(dir, 'test/fixtures.ts'), text);
    return loadConfig(dir);
  };

  test('changing one fixture reaches the screens built from it, their flows, and the tests that import it', async () => {
    const dir = await app();
    const cfg = await change(dir, "export const journal = { places: 3 };\nexport const social = { friends: ['priya', 'sam'] };\n");
    const p = await planFromGit(cfg, 'HEAD');
    expect(p.everything).toBe(false);
    expect(p.screens).toEqual(['friends']);
    expect(p.flows).toEqual(['friends']);
    expect(p.reasons['screen friends']).toContain('setup in vet.config.ts changed (test/fixtures.ts)');
    // Tests are traced by file: this one imports the fixtures; the other doesn't.
    expect(p.tests.map((t) => t.split('/').pop())).toEqual(['journal.test.ts']);
    expect(p.unsure).toBeUndefined();
    // The copies vet loads the old config from are gone.
    expect(sh(dir, 'git', 'status', '--porcelain').stdout.toString().trim()).toBe('M test/fixtures.ts');
  });

  test('adding a fixture nothing uses yet reaches no screen or flow', async () => {
    const dir = await app();
    const cfg = await change(dir, "export const journal = { places: 3 };\nexport const social = { friends: ['priya'] };\nexport const later = 1;\n");
    const p = await planFromGit(cfg, 'HEAD');
    expect(p.screens).toEqual([]);
    expect(p.flows).toEqual([]);
  });

  test('a fixture a test imports reaches that test', async () => {
    const dir = await app();
    const cfg = await change(dir, "export const journal = { places: 4 };\nexport const social = { friends: ['priya'] };\n");
    const p = await planFromGit(cfg, 'HEAD');
    expect(p.tests.map((t) => t.split('/').pop())).toEqual(['journal.test.ts']);
    expect(p.screens).toEqual(['journal']);
  });

  test("without a base it can't tell, says so, and runs every screen", async () => {
    const dir = await app();
    const cfg = await change(dir, "export const journal = { places: 5 };\nexport const social = {};\n");
    const p = await planFor(cfg, [join(dir, 'test/fixtures.ts')]);
    expect(p.screens.sort()).toEqual(['friends', 'journal', 'settings']);
    expect(p.unsure?.[0]).toContain("can't tell");
    expect(p.reasons['screen settings']).toContain("can't tell");
  });

  test('a fixtures file listed in global still runs everything, and plan says it can be traced', async () => {
    const dir = await app(['package.json', 'vet.config.ts', 'test/fixtures.ts']);
    const cfg = await change(dir, "export const journal = { places: 3 };\nexport const social = { friends: ['priya', 'sam'] };\n");
    const p = await planFromGit(cfg, 'HEAD');
    expect(p.everything).toBe(true);
    expect(p.unsure?.[0]).toContain('take it out of `global`');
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
  const { idle, jobs, runAll, Slots } = await import('../src/run');
  type Job = import('../src/run').Job;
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
    const GB = 2 ** 30;
    expect(jobs(false, 0, 16 * GB)).toBe(1);
    expect(jobs(false, 3, 16 * GB)).toBe(3);
    expect(jobs(false, 8, 8 * GB)).toBe(4);
    expect(jobs(false, 4, 1 * GB)).toBe(1);
    expect(jobs()).toBeGreaterThanOrEqual(1);
  });

  test('the prebuilt bundle takes two jobs per core, as memory allows', () => {
    const GB = 2 ** 30;
    expect(jobs(true, 4, 16 * GB)).toBe(8);
    expect(jobs(true, 8, 8 * GB)).toBe(5);
    expect(jobs(true, 0, 16 * GB)).toBe(1);
  });

  test('a job that waits gives its place to the next, and comes back ahead of jobs not yet started', async () => {
    const slots = new Slots(1);
    const order: string[] = [];
    let release!: () => void;
    const waiting = new Promise<void>((r) => {
      release = r;
    });
    const a = (async () => {
      await slots.take();
      order.push('a starts');
      await slots.idle(() => waiting);
      order.push('a back');
      slots.give();
    })();
    const b = (async () => {
      await slots.take();
      order.push('b starts');
      release();
      await Bun.sleep(5);
      order.push('b ends');
      slots.give();
    })();
    const c = (async () => {
      await slots.take();
      order.push('c starts');
      slots.give();
    })();
    await Promise.all([a, b, c]);
    // b ran while a waited; a came back before c, which hadn't started.
    expect(order).toEqual(['a starts', 'b starts', 'b ends', 'a back', 'c starts']);
  });

  test('a fixed wait inside a run lets another job work', async () => {
    let busy = 0;
    let most = 0;
    const work = (name: string, waits: boolean): Job => ({
      name,
      async run() {
        busy++;
        most = Math.max(most, busy);
        if (waits) await idle(async () => {
          busy--;
          await Bun.sleep(30);
          busy++;
        });
        else await Bun.sleep(10);
        busy--;
        return { ok: true, findings: [] };
      },
    });
    const t = Date.now();
    const rs = await runAll(cfg, [work('flow w', true), work('flow x', false), work('flow y', false)], { limit: 1 });
    expect(rs.every((r) => r.ok)).toBe(true);
    // Never more than one working at once, and the two short jobs ran inside the long one's wait.
    expect(most).toBe(1);
    expect(Date.now() - t).toBeLessThan(55);
  });
});

describe('the prebuilt web bundle', async () => {
  const { buildWeb, serveBuilt } = await import('../src/built');
  const app = mkdtempSync(join(tmpdir(), 'vet-built-'));
  afterAll(() => rmSync(app, { recursive: true, force: true }));
  const cfg = (command: string[]) =>
    ({ appDir: app, stateDir: join(app, '.vet'), web: { command: [], port: 0, env: { FROM_WEB: 'w' }, build: { command, dir: 'out', env: { FROM_BUILD: 'b' } } } }) as unknown as Parameters<typeof buildWeb>[0];
  const script = (body: string) => ['bash', '-c', body];

  test('builds from the app into a fresh dir, with web.env under build.env', async () => {
    mkdirSync(join(app, 'out'), { recursive: true });
    writeFileSync(join(app, 'out', 'stale.js'), 'old');
    const r = await buildWeb(cfg(script('mkdir -p out && echo "$FROM_WEB$FROM_BUILD" > out/index.html')));
    expect(r.ok).toBe(true);
    expect(r.name).toBe('web build');
    expect(readFileSync(join(app, 'out', 'index.html'), 'utf8').trim()).toBe('wb');
    expect(existsSync(join(app, 'out', 'stale.js'))).toBe(false);
  });

  test('a build from the same files is used again; any other key builds afresh', async () => {
    const counter = join(app, 'builds');
    rmSync(counter, { force: true });
    const c = cfg(script(`echo x >> ${counter} && mkdir -p out && echo app > out/index.html`));
    const first = await buildWeb(c, 'k1');
    expect(first.ok).toBe(true);
    expect(first.cached).toBeUndefined();
    const again = await buildWeb(c, 'k1');
    expect(again.ok).toBe(true);
    expect(again.cached).toBeDefined();
    expect((await buildWeb(c, 'k2')).cached).toBeUndefined();
    // No key (--no-cache): always builds.
    expect((await buildWeb(c)).cached).toBeUndefined();
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(3);
    // A build that went missing is built again, whatever the stamp says.
    await buildWeb(c, 'k3');
    rmSync(join(app, 'out'), { recursive: true });
    expect((await buildWeb(c, 'k3')).cached).toBeUndefined();
  });

  test('a failing build fails with its output; one that writes no index.html says so', async () => {
    const bad = await buildWeb(cfg(script('echo broken bundle >&2; exit 3')));
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain('broken bundle');
    const empty = await buildWeb(cfg(script('true')));
    expect(empty.ok).toBe(false);
    expect(empty.output).toContain('index.html');
  });

  test('serves files, index.html for every other route, and nothing outside its dir', async () => {
    mkdirSync(join(app, 'site', '_expo'), { recursive: true });
    writeFileSync(join(app, 'site', 'index.html'), '<p>app</p>');
    writeFileSync(join(app, 'site', '_expo', 'entry.js'), 'js');
    writeFileSync(join(app, 'secret.txt'), 'no');
    const s = serveBuilt(join(app, 'site'));
    try {
      expect(await (await fetch(`${s.url}/_expo/entry.js`)).text()).toBe('js');
      const route = await fetch(`${s.url}/settings`);
      expect(await route.text()).toBe('<p>app</p>');
      expect(route.headers.get('content-type')).toContain('text/html');
      expect(await (await fetch(`${s.url}/..%2fsecret.txt`)).text()).toBe('<p>app</p>');
    } finally {
      s.stop();
    }
  });
});

describe('device runs with the agemu driver, against a fake agemu', () => {
  const made: string[] = [];
  const saved = { ...process.env };
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
    process.env = saved;
  });
  /** An app with flows, a fake adb (its emulator runs AVD Pixel_E2E), and a fake agemu that logs each call and shows `home` saying "Hello". */
  const rig = async (flows: Record<string, string>, agemuDevices = '[{"id":"android:Pixel_E2E","name":"agemu-pixel","platform":"android","state":"booted"}]') => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-agemu-'));
    made.push(dir);
    const tree = JSON.stringify({ width: 1080, height: 2400, root: { role: 'window', frame: { x: 0, y: 0, w: 1080, h: 2400 }, children: [{ id: 'home', role: 'other', enabled: true, frame: { x: 0, y: 100, w: 1080, h: 200 }, children: [{ role: 'text', text: 'Hello there', frame: { x: 10, y: 110, w: 500, h: 50 } }] }] } });
    const files: Record<string, string> = {
      'vet.config.ts': "export default { sources: ['src'], web: { command: ['true'], port: 0 }, screens: {}, flows: 'flows', native: { ready: 'home', fingerprint: false, driver: 'agemu' } };\n",
      'app.json': '{"expo":{"slug":"fake","scheme":"fake","android":{"package":"com.example.fake"}}}\n',
      ...Object.fromEntries(Object.entries(flows).map(([n, t]) => [`flows/${n}.flow`, t])),
      'bin/adb': `#!/bin/sh
echo "$*" >> "${dir}/adb.log"
case "$*" in
  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;
  *"emu avd name"*) printf 'Pixel_E2E\\nOK\\n' ;;
  *getprop*) echo 1 ;;
esac
exit 0
`,
      'bin/agemu': `#!/bin/sh
echo "$*" >> "${dir}/agemu.log"
case "$1" in
  devices) echo '${agemuDevices}' ;;
  ui) echo '${tree}' ;;
  screenshot) shift; while [ "$1" != "-o" ]; do shift; done; echo png > "$2" ;;
esac
exit 0
`,
    };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text, { mode: 0o755 });
    }
    process.env.PATH = `${join(dir, 'bin')}:${saved.PATH}`;
    process.env.VET_AGEMU_WAIT_MS = '300';
    const cfg = await loadConfig(dir);
    const log: string[] = [];
    const run = () => deviceRun(cfg, { platform: 'android', flows: [], release: true, log: (x) => log.push(x) });
    const calls = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
    return { run, calls, log };
  };

  test('runs each flow from a clean launch through agemu, on the agemu device for the emulator vet picked', async () => {
    const { run, calls } = await rig({ a: 'open /\nsee home\nsee home "Hello"\ntap home\ntap "Hello"\nstate {"x":1}\nclock +5m\nopen /settings\nshot one\n' });
    const results = await run();
    expect(results.map((r) => [r.name, r.ok, r.output])).toEqual([['device android a', true, undefined]]);
    const a = calls('agemu.log');
    expect(a).toContain('clear-data -d android:Pixel_E2E com.example.fake');
    // Android 17's local-network permission, revoked by the clear, is granted back before launch.
    expect(calls('adb.log')).toContain('-s emulator-5554 shell pm grant com.example.fake android.permission.ACCESS_LOCAL_NETWORK');
    expect(a).toContain('launch -d android:Pixel_E2E com.example.fake --wait-id home');
    expect(a).toContain('tap -d android:Pixel_E2E --id home');
    expect(a).toContain('tap -d android:Pixel_E2E --contains Hello');
    expect(a).toContain(`open -d android:Pixel_E2E fake://vet/state?patch=${encodeURIComponent('{"x":1}')}`);
    expect(a).toContain('open -d android:Pixel_E2E fake://vet/clock?advance=300000');
    expect(a).toContain('open -d android:Pixel_E2E fake://settings');
    // The first `open /` is the launch itself; vet's own teardown still runs.
    expect(a).not.toContain('fake:// ');
    expect(calls('adb.log')).toContain('-s emulator-5554 shell am force-stop com.example.fake');
  }, 20_000);

  test('a step that never holds fails its flow, naming the step, and the next flow still runs', async () => {
    const { run } = await rig({ a: 'open /\nsee missing\ntap home\n', b: 'open /\ngone missing\n' });
    const results = await run();
    const a = results.find((r) => r.name === 'device android a')!;
    const b = results.find((r) => r.name === 'device android b')!;
    expect(a.ok).toBe(false);
    expect(a.output).toContain('see missing: no missing on screen');
    expect(b.ok).toBe(true);
  }, 20_000);

  test('a device agemu did not make stops the run, saying how to make one', async () => {
    const { run } = await rig({ a: 'open /\n' }, '[]');
    await expect(run()).rejects.toThrow(/agemu drives only the devices it made/);
  }, 20_000);
});

describe('agemu: finding a target on screen', async () => {
  const { matches } = await import('../src/agemu');
  const f = (y: number) => ({ x: 0, y, w: 100, h: 40 });
  const t = { width: 400, height: 800, root: { frame: f(0), children: [{ id: 'row', frame: f(10), children: [{ text: 'Buy kettle', frame: f(10) }] }, { id: 'below', frame: f(900) }] } };
  test('by id; by text the innermost holder; off-screen elements are not on screen', () => {
    expect(matches(t, { id: 'row' }).length).toBe(1);
    expect(matches(t, { text: 'kettle' }).map((e) => e.text)).toEqual(['Buy kettle']);
    expect(matches(t, { id: 'below' })).toEqual([]);
  });

  test("iOS's \"Open in\" alert: its Open button only when the alert's title is on screen", async () => {
    const { openAlertButton } = await import('../src/agemu');
    const open = { role: 'button', label: 'Open', frame: { x: 615, y: 1350, w: 420, h: 144 } };
    const alert = { width: 1206, height: 2622, root: { frame: f(0), children: [{ label: 'Open in “Crumbtrail (Dev)”?', frame: f(900) }, { role: 'button', label: 'Cancel', frame: f(1000) }, open] } };
    expect(openAlertButton(alert)).toBe(open);
    // An app's own "Open" button, with no alert, is left alone.
    expect(openAlertButton({ width: 1206, height: 2622, root: { frame: f(0), children: [open] } })).toBeUndefined();
  });
});

describe('the iOS build identity vet records with the fingerprint', async () => {
  const { buildIdentity } = await import('../src/fingerprint');
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const app = (dylib: string) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'vet-app-')), 'X.app');
    made.push(dirname(dir));
    mkdirSync(dir);
    writeFileSync(join(dir, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>X</string></dict></plist>');
    writeFileSync(join(dir, 'X'), 'stub');
    writeFileSync(join(dir, 'X.debug.dylib'), dylib);
    return dir;
  };
  test('the same build copied again (as Maestro reinstalls it) is the same; a rebuilt one is not', () => {
    const a = buildIdentity(app('code v1'));
    expect(a).toMatch(/^sha256:[0-9a-f]{32}$/);
    expect(buildIdentity(app('code v1'))).toBe(a);
    expect(buildIdentity(app('code v2'))).not.toBe(a);
  });
});

describe('vet init', () => {
  const bin = resolve(import.meta.dir, '../bin/vet.ts');
  const app = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-init-'));
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    return dir;
  };
  const vet = (dir: string, ...args: string[]) => Bun.spawnSync(['bun', bin, ...args], { cwd: dir, env: { ...process.env, FORCE_COLOR: '0' } });
  const fresh = () => app({
    'package.json': '{"name":"x","scripts":{"start":"expo start"}}\n',
    'app.json': '{"expo":{"name":"X"}}\n',
    'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n',
    'biome.json': '{}',
    'src/app/(tabs)/index.tsx': 'export default () => null;\n',
    'test/a.test.ts': '',
  });

  test('a new app becomes a phone app by default, with a config built from what it has', async () => {
    const dir = fresh();
    const r = init(dir);
    expect(r.platforms).toEqual(['ios', 'android']);
    expect(r.preview).toBe(true);
    const cfg = readFileSync(join(dir, 'vet.config.ts'), 'utf8');
    expect(cfg).toContain("platforms: ['ios', 'android'],");
    expect(cfg).toContain("aliases: { '@/': 'src/' }");
    expect(cfg).toContain("lint: { command: ['bunx', 'biome'");
    expect(cfg).toContain("home: { route: '/', file: 'src/app/(tabs)/index.tsx' }");
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts).toEqual({ start: 'expo start', vet: 'vet' });
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.vet/');
    // The written config loads, with the choice in it (it imports @mach5apps/vet, so point that here).
    writeFileSync(join(dir, 'vet.config.ts'), cfg.replace("'@mach5apps/vet'", `'${resolve(import.meta.dir, '../src/config')}'`));
    const loaded = await loadConfig(dir);
    expect(loaded.platforms).toEqual(['ios', 'android']);
    expect(loaded.preview).toBe(true);
  });

  test('run again it changes nothing; --web and --no-web flip the one line', () => {
    const dir = fresh();
    init(dir);
    expect(init(dir).changes).toEqual([]);
    const web = init(dir, { web: true });
    expect(web.platforms).toEqual(['ios', 'android', 'web']);
    expect(web.changes).toEqual(['updated vet.config.ts: ships on ios, android, web']);
    // Without a flag, the app's choice stands.
    expect(init(dir).platforms).toEqual(['ios', 'android', 'web']);
    init(dir, { web: false });
    const cfg = readFileSync(join(dir, 'vet.config.ts'), 'utf8');
    expect(cfg.match(/platforms:/g)?.length).toBe(1);
    expect(cfg.match(/Where the app ships/g)?.length).toBe(1);
    expect(cfg).toContain("platforms: ['ios', 'android'],");
  });

  test("an existing config keeps everything else; app.json gets web back while the preview needs it", () => {
    const dir = app({
      'package.json': '{"name":"x","scripts":{"vet":"vet"}}\n',
      'app.json': '{"expo":{"name":"X","platforms":["ios","android"]}}\n',
      '.gitignore': 'node_modules\n.vet/\n',
      'vet.config.ts': "import { defineConfig } from '@mach5apps/vet';\n\nexport default defineConfig({\n  sources: ['src'],\n  web: { command: ['x'], port: 1 },\n  native: { ready: 'x', platforms: ['nested'] },\n});\n",
    });
    const r = init(dir);
    expect(r.changes).toEqual(['updated vet.config.ts: ships on ios, android', 'updated app.json: platforms ["ios","android","web"]']);
    expect(readFileSync(join(dir, 'vet.config.ts'), 'utf8')).toBe(
      "import { defineConfig } from '@mach5apps/vet';\n\nexport default defineConfig({\n  // Where the app ships (vet init --web | --no-web). iOS and Android: the browser is vet's preview of the phone app.\n  platforms: ['ios', 'android'],\n  sources: ['src'],\n  web: { command: ['x'], port: 1 },\n  native: { ready: 'x', platforms: ['nested'] },\n});\n",
    );
  });

  test('--no-preview turns the browser off and takes the web out of app.json; --web refuses it', () => {
    const dir = fresh();
    const r = init(dir, { preview: false });
    expect(r.preview).toBe(false);
    expect(readFileSync(join(dir, 'vet.config.ts'), 'utf8')).toContain('  preview: false,\n');
    expect(readFileSync(join(dir, 'vet.config.ts'), 'utf8')).not.toContain('web: {');
    expect(JSON.parse(readFileSync(join(dir, 'app.json'), 'utf8')).expo.platforms).toEqual(['ios', 'android']);
    expect(() => init(dir, { web: true })).toThrow(/don't go together/);
    // Turned back on, the line goes and app.json serves the web again.
    init(dir, { preview: true });
    expect(readFileSync(join(dir, 'vet.config.ts'), 'utf8')).not.toContain('preview:');
    expect(readFileSync(join(dir, 'vet.config.ts'), 'utf8')).toContain("  web: {\n    command: ['bunx', 'expo', 'start', '--web'");
    expect(JSON.parse(readFileSync(join(dir, 'app.json'), 'utf8')).expo.platforms).toEqual(['ios', 'android', 'web']);
  });

  test('the bin: --dry-run writes nothing, --json says the choice', () => {
    const dir = fresh();
    const dry = vet(dir, 'init', '--no-web', '--dry-run');
    expect(dry.exitCode).toBe(0);
    expect(dry.stdout.toString()).toContain('would have created vet.config.ts');
    expect(existsSync(join(dir, 'vet.config.ts'))).toBe(false);
    const r = vet(dir, 'init', '--web', '--json');
    expect(JSON.parse(r.stdout.toString()).platforms).toEqual(['ios', 'android', 'web']);
    expect(vet(dir, 'init', '--web', '--no-web').exitCode).toBe(2);
  });

  test('with no preview, gate checks the rest and says the screens and flows are for vet device', () => {
    const dir = app({
      'package.json': '{"name":"x"}\n',
      'vet.config.ts': `import { defineConfig } from '${resolve(import.meta.dir, '../src/config')}';\nexport default defineConfig({\n  preview: false,\n  sources: ['src'],\n  typecheck: ['true'],\n  screens: { home: { route: '/', file: 'src/a.ts' } },\n});\n`,
      'src/a.ts': 'export const a = 1;\n',
    });
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
    const r = vet(dir, 'gate', '--json');
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout.toString());
    expect(out.results.map((x: { name: string }) => x.name)).toEqual(['typecheck', 'screens and flows']);
    expect(out.results[1].skipped).toContain('vet device');
    expect(vet(dir, 'drive', 'tap x').stderr.toString()).toContain('preview: false');
  });
});
