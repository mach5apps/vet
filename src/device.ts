// `vet device ios|android`: the .flow files (and any hand-written Maestro flows) on a simulator or
// emulator, with Maestro. Unix only: macOS for iOS, macOS or Linux (WSL included) for Android.
//
// The run: find Maestro and a Java it accepts, find the device (on Android, start adb and boot an
// AVD when none is up), check the dev build was built from this tree's native code, run the app's
// `before` hook, steady the device (frozen status bar, no animations, the soft keyboard), start or
// reuse this checkout's Metro and bundle once before the app asks, write the flows as Maestro YAML,
// run them in one `maestro test`, and read each flow's result back from its JUnit report. Then,
// pass or fail, close the app and remove the `adb reverse` forwards, so nothing on the device keeps
// calling servers that are about to stop.
//
// Nothing waits without a limit: every adb call has one (android.ts), and Maestro is stopped when
// it prints nothing for `native.idleMinutes`.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { adb, adbServer, bootAvd, completeEnv, devices, findAdb, grantLocalNetwork } from './android';
import type { Loaded, NativeApp } from './config';
import { type BuildTarget, checkFingerprint, logcatHint } from './fingerprint';
import { agemuDevice, caller, findAgemu, runFlowsWithAgemu } from './agemu';
import { devClientLink, maestroFiles, type MaestroTarget, type Platform } from './maestro';
import { flowFiles } from './plan';
import type { Result } from './run';
import { deviceSpec, ensure, portOf, processTree } from './server';
import { Setup } from './setup';
import { parseFlow } from './steps';

export { findAdb };

export interface DeviceOptions {
  platform: Platform;
  /** .flow names to run; empty runs all of them, and the hand-written Maestro flows too. */
  flows: string[];
  /** Write screenshot baselines instead of comparing against them. */
  record?: boolean;
  /** The installed build is a release build: no dev server, launched as it is. */
  release?: boolean;
  /** A device id (adb serial or simulator UDID), when more than one is up. */
  device?: string;
  log: (s: string) => void;
  /** Stream Maestro's own output while it runs. */
  stream?: boolean;
  /** Android: don't boot an AVD when no device is up; stop and say so. */
  noBoot?: boolean;
  /** Overrides native.driver for this run. */
  driver?: 'maestro' | 'agemu';
}

const out = (cmd: string, args: string[]) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 });
  } catch {
    return '';
  }
};

/** The major version of the JDK at `home`, from its `release` file (0 when there is none). */
function javaMajor(home: string): number {
  try {
    const v = /JAVA_VERSION="([^"]+)"/.exec(readFileSync(join(home, 'release'), 'utf8'))?.[1] ?? '';
    const [a, b] = v.split('.').map(Number);
    return a === 1 ? b : a;
  } catch {
    return 0;
  }
}

/**
 * A JDK 17+ for Maestro. JAVA_HOME may point at an older one on purpose (another tool needs it),
 * so look past it: macOS's java_home, the usual JVM directories, Android Studio's bundled JBR.
 */
export function findJavaHome(): string | undefined {
  const candidates = [process.env.JAVA_HOME];
  if (process.platform === 'darwin') candidates.push(out('/usr/libexec/java_home', ['-v', '17+']).trim());
  // ~/.local/share and ~/.local/lib: a JDK unpacked by hand (jdk-17), which a fresh shell has no JAVA_HOME for.
  const roots = ['/Library/Java/JavaVirtualMachines', '/usr/lib/jvm', join(homedir(), '.sdkman/candidates/java'), join(homedir(), '.local/share'), join(homedir(), '.local/lib')];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root)) if (root.includes('.local') ? /^(jdk|java|openjdk|temurin)/i.test(d) : true) candidates.push(join(root, d), join(root, d, 'Contents', 'Home'));
  }
  candidates.push('/Applications/Android Studio.app/Contents/jbr/Contents/Home', join(homedir(), 'android-studio/jbr'), '/opt/android-studio/jbr', '/snap/android-studio/current/jbr');
  return candidates.find((h) => h && javaMajor(h) >= 17);
}

export function findMaestro(): string {
  for (const dir of (process.env.PATH ?? '').split(':')) if (dir && existsSync(join(dir, 'maestro'))) return join(dir, 'maestro');
  const home = join(homedir(), '.maestro', 'bin', 'maestro');
  if (existsSync(home)) return home;
  throw new Setup('Maestro is not installed. Install it with:\n  curl -fsSL https://get.maestro.mobile.dev | bash\n(https://docs.maestro.dev/getting-started/installing-maestro)');
}

/** UDIDs of the booted iOS simulators. */
export function iosSimulators(): string[] {
  const json = out('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  if (!json) return [];
  const { devices } = JSON.parse(json) as { devices: Record<string, { udid: string; state: string }[]> };
  return Object.values(devices).flat().filter((d) => d.state === 'Booted').map((d) => d.udid);
}

/** The Android device to drive: the one asked for, the one up, or an AVD booted for the run. */
async function pickAndroid(cfg: Loaded, o: DeviceOptions, bin: string): Promise<string> {
  await adbServer(bin, cfg.stateDir, o.log);
  const up = devices(bin);
  if (o.device) {
    if (!up.includes(o.device)) throw new Setup(`No android device "${o.device}" is up. Up: ${up.join(', ') || 'none'}`);
    return o.device;
  }
  if (up.length === 0) {
    if (o.noBoot) throw new Setup('No Android emulator or device is up (and --no-boot). Start one: emulator -avd <name> (list them with emulator -list-avds), or Android Studio → Device Manager.');
    return bootAvd(bin, process.env.VET_AVD || cfg.native?.android?.avd, cfg.stateDir, o.log);
  }
  if (up.length > 1) o.log(`${up.length} android devices up; using ${up[0]} (pick one with --device <id>)`);
  return up[0];
}

function pickIos(o: DeviceOptions): string {
  const up = iosSimulators();
  if (o.device) {
    if (!up.includes(o.device)) throw new Setup(`No ios simulator "${o.device}" is booted. Booted: ${up.join(', ') || 'none'}`);
    return o.device;
  }
  if (up.length === 0) throw new Setup('No iOS simulator is booted. Boot one: open -a Simulator, or xcrun simctl boot "<device name>".');
  if (up.length > 1) o.log(`${up.length} ios simulators booted; using ${up[0]} (pick one with --device <id>)`);
  return up[0];
}

/** The device and build a run (or `vet device build`) drives, with the environment made whole. */
export async function target(cfg: Loaded, o: DeviceOptions): Promise<BuildTarget & { app: NativeApp }> {
  if (!cfg.native) throw new Setup('vet.config.ts has no `native` section, so vet does not know how to run the app on a device. See "Device runs" in vet\'s README.');
  if (process.platform === 'win32') throw new Setup('vet device runs from macOS or Linux (WSL included), not Windows.');
  if (o.platform === 'ios' && process.platform !== 'darwin') throw new Setup('iOS simulators need macOS (Xcode). From Linux, run Android, or the iOS flows on a Mac or an EAS Workflow.');
  const filled = completeEnv();
  if (filled.length) o.log(`for the tools vet starts: ${filled.join(', ')}`);
  const bin = o.platform === 'android' ? findAdb() : undefined;
  const device = bin ? await pickAndroid(cfg, o, bin) : pickIos(o);
  const app = await nativeApp(cfg, o.platform, !!o.release);
  return { platform: o.platform, device, appId: app.appId, adb: bin, app };
}

/**
 * The app closed and the forwards gone. Left behind, the dev client keeps reconnecting through a
 * forward to a stopped server, and each refused connection blocks adb's server for minutes.
 */
function teardown(t: BuildTarget, ports: number[], log: (s: string) => void) {
  try {
    if (t.platform === 'android') {
      adb(t.adb!, ['-s', t.device, 'shell', 'am', 'force-stop', t.appId]);
      for (const p of ports) adb(t.adb!, ['-s', t.device, 'reverse', '--remove', `tcp:${p}`]);
    } else spawnSync('xcrun', ['simctl', 'terminate', t.device, t.appId], { stdio: 'ignore', timeout: 20_000 });
  } catch (e) {
    log(`teardown: ${(e as Error).message.split('\n')[0]}`);
  }
}

/**
 * Before `vet server stop` stops the device server: on each Android device that answers within a
 * few seconds, the dev build closed and Metro's forward removed.
 */
export async function releaseDevices(cfg: Loaded, log: (s: string) => void): Promise<void> {
  if (!cfg.native || !existsSync(join(cfg.stateDir, 'device-server.pid'))) return;
  let bin: string;
  let up: string[];
  try {
    bin = findAdb();
    up = devices(bin, 3000);
  } catch {
    return;
  }
  const app = await nativeApp(cfg, 'android', false);
  const port = portOf(cfg, deviceSpec(cfg));
  for (const serial of up) teardown({ platform: 'android', device: serial, appId: app.appId, adb: bin }, [port], log);
  if (up.length) log(`closed ${app.appId} and removed the :${port} forward on ${up.join(', ')}`);
}

/** The build to drive: the config's, filled in from app.json. */
export async function nativeApp(cfg: Loaded, platform: Platform, release: boolean): Promise<NativeApp> {
  const expo = (await Bun.file(join(cfg.appDir, 'app.json')).json().catch(() => ({})))?.expo ?? {};
  const fromJson: NativeApp = {
    appId: (platform === 'ios' ? expo.ios?.bundleIdentifier : expo.android?.package) ?? 'app',
    scheme: (Array.isArray(expo.scheme) ? expo.scheme[0] : expo.scheme) ?? expo.slug ?? 'app',
    slug: expo.slug ?? 'app',
  };
  const a = cfg.native?.app;
  return { ...fromJson, ...(typeof a === 'function' ? a({ platform, release }) : a) };
}

/**
 * The same screen every run, for screenshots: Android's demo mode pins the status bar (12:00, full
 * battery and signal, no notification icons); animations off; the soft keyboard always shown (once
 * the emulator window is clicked, Android takes the computer's keyboard for a hardware one and hides
 * it, which changes the layout); and no stylus handwriting tutorial over text fields.
 */
function steadyAndroid(bin: string, serial: string) {
  const sh = (...a: string[]) => adb(bin, ['-s', serial, 'shell', ...a]);
  const demo = (...extras: string[]) => sh('am', 'broadcast', '-a', 'com.android.systemui.demo', ...extras);
  sh('settings', 'put', 'global', 'sysui_demo_allowed', '1');
  demo('-e', 'command', 'enter');
  demo('-e', 'command', 'clock', '-e', 'hhmm', '1200');
  demo('-e', 'command', 'battery', '-e', 'level', '100', '-e', 'plugged', 'false');
  demo('-e', 'command', 'network', '-e', 'wifi', 'show', '-e', 'level', '4');
  demo('-e', 'command', 'network', '-e', 'mobile', 'show', '-e', 'level', '4', '-e', 'datatype', 'none');
  demo('-e', 'command', 'notifications', '-e', 'visible', 'false');
  for (const k of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) sh('settings', 'put', 'global', k, '0');
  sh('settings', 'put', 'secure', 'show_ime_with_hard_keyboard', '1');
  sh('settings', 'put', 'secure', 'stylus_handwriting_enabled', '0');
}

/** The simulator's status bar pinned (9:41, full battery and signal), so screenshots don't drift. */
function steadyIos(udid: string) {
  spawnSync('xcrun', ['simctl', 'status_bar', udid, 'override', '--time', '9:41', '--batteryState', 'charged', '--batteryLevel', '100', '--wifiBars', '3', '--cellularBars', '4'], { stdio: 'ignore', timeout: 20_000 });
}

/**
 * Bundles once before the app asks. After a change Metro can take longer to rebuild than the dev
 * client waits, and the first launch fails with "There was a problem loading the project".
 */
async function warm(port: number, platform: Platform) {
  const manifest = await fetch(`http://localhost:${port}/`, { headers: { 'expo-platform': platform, accept: 'application/expo+json,application/json' }, signal: AbortSignal.timeout(120_000) });
  const { launchAsset } = (await manifest.json()) as { launchAsset: { url: string } };
  const url = new URL(launchAsset.url);
  url.hostname = 'localhost';
  const bundle = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  await bundle.arrayBuffer();
  if (!bundle.ok) throw new Error(`the ${platform} bundle came back ${bundle.status}`);
}

/** Hand-written Maestro flows: every *.yaml under the directory, except subflows and the workspace config. */
export function handWritten(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.ya?ml$/.test(f) && !f.split(sep).includes('subflows') && basename(f) !== 'config.yaml')
    .map((f) => join(dir, f))
    .sort();
}

/** One result per flow from Maestro's JUnit report. */
export function readJunit(xml: string): { name: string; ok: boolean; ms: number; failure?: string }[] {
  const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const cases: { name: string; ok: boolean; ms: number; failure?: string }[] = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[1])?.[1];
    const body = m[3] ?? '';
    const failure = /<(failure|error)\b([^>]*)>([\s\S]*?)<\/\1>|<(failure|error)\b([^>]*)\/>/.exec(body);
    const message = failure ? decodeXml((failure[3] || /message="([^"]*)"/.exec(failure[2] ?? failure[5] ?? '')?.[1] || 'failed').trim()) : undefined;
    cases.push({ name: decodeXml(attr('name') ?? attr('id') ?? '?'), ok: !failure, ms: Number(attr('time') ?? 0) * 1000, failure: message });
  }
  return cases;
}

/** Copies recorded baselines (`vet-baselines/<platform>/<name>.png` in Maestro's output) to the app's baselines. */
function collectBaselines(outDir: string, baselines: string, log: (s: string) => void, appDir: string): number {
  const marker = `vet-baselines${sep}`;
  let n = 0;
  for (const f of readdirSync(outDir, { recursive: true, encoding: 'utf8' })) {
    const at = f.lastIndexOf(marker);
    if (at === -1 || !f.endsWith('.png')) continue;
    const target = join(baselines, f.slice(at + marker.length));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(outDir, f), target);
    log(`  baseline → ${relative(appDir, target)}`);
    n++;
  }
  return n;
}

/**
 * The flows a device run runs: those asked for (all, when none are), less those whose
 * `# platforms:` header doesn't name this platform, which are `left` (vet#38).
 */
export function deviceFlows(all: Record<string, string>, asked: string[], platform: string): { names: string[]; left: string[] } {
  const wanted = asked.length ? asked : Object.keys(all);
  for (const n of wanted) if (!all[n]) throw new Setup(`No flow "${n}". Flows: ${Object.keys(all).join(', ')}`);
  const runs = (n: string) => parseFlow(all[n]).platforms?.includes(platform) ?? true;
  return { names: wanted.filter(runs), left: wanted.filter((n) => !runs(n)) };
}

/** What vet device does on the device for a flow, where it can (Android): see the routes in answerServer. */
export interface DeviceKeys {
  /** Puts the keyboard away if it's up; says whether it was. */
  hideKeyboard(): boolean;
  /** Moves the focused field's cursor to the end of its text. */
  fieldEnd(): void;
}

/**
 * Android's: the keyboard put away with Escape (Back would also leave the screen), and the cursor
 * moved with Ctrl+End. The input dump is over 1 MB: filtered on the device.
 */
const androidKeys = (bin: string, device: string): DeviceKeys => ({
  hideKeyboard() {
    const up = /mInputShown=true/.test(adb(bin, ['-s', device, 'shell', 'dumpsys input_method | grep mInputShown']).out);
    if (up) adb(bin, ['-s', device, 'shell', 'input', 'keyevent', '111']);
    return up;
  },
  fieldEnd() {
    adb(bin, ['-s', device, 'shell', 'input', 'keycombination', '113', '123']);
  },
});

/**
 * Where the app's dev build answers `expect` steps for one run: it POSTs to /expect/<id>, and the
 * flow's script GETs the same path, held open until the answer comes (or 8 s pass). Where vet can
 * act on the device (`keys`): POST /keyboard/hide puts the keyboard away for a flow about to scroll,
 * and says whether it was up; POST /field/end moves the cursor to the end before `type` erases.
 */
export function answerServer(keys?: DeviceKeys) {
  const answers = new Map<string, unknown>();
  const waiting = new Map<string, (a: unknown) => void>();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/keyboard/hide') return Response.json({ hidden: keys?.hideKeyboard() ?? false });
      if (path === '/field/end') {
        keys?.fieldEnd();
        return Response.json({ ok: true });
      }
      const id = decodeURIComponent(path.replace(/^\/expect\//, ''));
      if (req.method === 'POST') {
        const a = await req.json().catch(() => ({ ok: false, message: 'the app sent an answer vet could not read' }));
        const w = waiting.get(id);
        if (w) {
          waiting.delete(id);
          w(a);
        } else answers.set(id, a);
        return new Response('ok');
      }
      let a = answers.get(id);
      answers.delete(id);
      a ??= await new Promise((done) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          done({ ok: false, message: `the app never answered expect ${id}: is this a dev build that handles vet links (<scheme>://vet/...)?` });
        }, 8000);
        waiting.set(id, (x) => {
          clearTimeout(timer);
          done(x);
        });
      });
      return Response.json(a);
    },
  });
  return { port: server.port as number, stop: () => server.stop(true) };
}

export async function deviceRun(cfg: Loaded, o: DeviceOptions): Promise<Result[]> {
  const t = await target(cfg, o);
  const native = cfg.native!;
  const driver = o.driver ?? (process.env.VET_DRIVER as 'maestro' | 'agemu' | undefined) ?? native.driver ?? 'maestro';
  if (driver === 'agemu') return agemuRun(cfg, o, t);
  const maestro = findMaestro();
  const javaHome = findJavaHome();
  if (!javaHome && !/version "(1[7-9]|[2-9]\d)/.test(spawnSync('java', ['-version'], { encoding: 'utf8', timeout: 30_000 }).stderr ?? '')) {
    throw new Setup('Maestro needs Java 17 or newer, and none was found. Install a JDK 17+ (macOS: brew install openjdk@17; Ubuntu: sudo apt install openjdk-17-jdk), or set JAVA_HOME to one.');
  }
  // Before anything slow: a dev build older than the tree's native code fails every flow at launch.
  if (!o.release && native.fingerprint !== false) checkFingerprint(cfg, t, o.log);
  const started = Date.now();
  const env = { ...native.env };

  if (native.before) {
    o.log(`before: ${native.before.join(' ')}`);
    const r = spawnSync(native.before[0], native.before.slice(1), { cwd: cfg.appDir, stdio: o.stream ? 'inherit' : 'pipe', encoding: 'utf8', env: { ...process.env, ...env, VET_PLATFORM: o.platform } });
    if (r.status !== 0) return [{ name: 'device before', ok: false, ms: Date.now() - started, findings: [], failing: 1, output: `${native.before.join(' ')} exited ${r.status}\n${(r.stdout ?? '') + (r.stderr ?? '')}`.trim() }];
  }

  // Android's keyboard covers where Maestro scrolls (vet#35); the simulator's never does the same.
  const answers = answerServer(o.platform === 'android' ? androidKeys(t.adb!, t.device) : undefined);
  const reversed: number[] = [];
  try {
    return await runFlows(cfg, o, t, { maestro, javaHome, answers, reversed, env, started });
  } finally {
    answers.stop();
    teardown(t, reversed, o.log);
  }
}

/**
 * A run with the agemu driver: the same setup and teardown as Maestro's, then vet runs each flow's
 * steps itself through agemu (see src/agemu.ts).
 */
async function agemuRun(cfg: Loaded, o: DeviceOptions, t: BuildTarget & { app: NativeApp }): Promise<Result[]> {
  const native = cfg.native!;
  const bin = findAgemu();
  if (!bin) throw new Setup('The agemu driver needs agentic-emulator: npm install -g agentic-emulator (or its install.sh), then agemu doctor.');
  const avdOf = (serial: string) => adb(t.adb!, ['-s', serial, 'emu', 'avd', 'name']).out.split('\n')[0]?.trim() || undefined;
  let id: string;
  try {
    id = agemuDevice(bin, o.platform, t.device, avdOf);
  } catch (e) {
    throw new Setup((e as Error).message);
  }
  if (!o.release && native.fingerprint !== false) checkFingerprint(cfg, t, o.log);
  const started = Date.now();
  if (native.before) {
    o.log(`before: ${native.before.join(' ')}`);
    const r = spawnSync(native.before[0], native.before.slice(1), { cwd: cfg.appDir, stdio: o.stream ? 'inherit' : 'pipe', encoding: 'utf8', env: { ...process.env, ...native.env, VET_PLATFORM: o.platform } });
    if (r.status !== 0) return [{ name: 'device before', ok: false, ms: Date.now() - started, findings: [], failing: 1, output: `${native.before.join(' ')} exited ${r.status}\n${(r.stdout ?? '') + (r.stderr ?? '')}`.trim() }];
  }
  const answers = answerServer();
  const reversed: number[] = [];
  try {
    const { devServer, vetUrl } = await prepare(cfg, o, t, answers.port, reversed);
    const root = join(cfg.stateDir, 'device', o.platform);
    rmSync(root, { recursive: true, force: true });
    const all = flowFiles(cfg);
    const { names, left } = deviceFlows(all, o.flows, o.platform);
    if (left.length) o.log(`left out on ${o.platform} (their # platforms: header): ${left.join(', ')}`);
    if (!o.flows.length && native.maestro && handWritten(resolve(cfg.appDir, native.maestro)).length) o.log(`agemu: the hand-written Maestro flows in ${native.maestro} don't run under agemu (run them with --driver maestro)`);
    o.log(`agemu: ${names.length} flow(s) on ${o.platform} ${id} (${o.release ? 'release build' : `dev build from ${devServer}`})`);
    const baselines = resolve(cfg.appDir, native.baselines ?? join(cfg.flows ?? 'flows', 'baselines'));
    return await runFlowsWithAgemu(
      {
        call: caller(bin, id),
        platform: o.platform,
        ...t.app,
        devServer,
        ready: native.ready,
        vetUrl,
        afterClear: o.platform === 'android' ? () => void grantLocalNetwork(t.adb!, t.device, t.app.appId) : undefined, outDir: join(root, 'out'), baselines: { dir: baselines, record: !!o.record }, timeoutMs: Number(process.env.VET_AGEMU_WAIT_MS) || undefined },
      Object.fromEntries(names.map((n) => [n, all[n]])),
      o.log,
    );
  } finally {
    answers.stop();
    teardown(t, reversed, o.log);
  }
}

interface RunState {
  maestro: string;
  javaHome?: string;
  answers: { port: number };
  /** The ports `adb reverse` forwards, for the teardown to remove. */
  reversed: number[];
  env: Record<string, string>;
  started: number;
}

/** The device steadied, Metro up and bundled, and the ports reversed: what both drivers need first. */
async function prepare(cfg: Loaded, o: DeviceOptions, t: BuildTarget & { app: NativeApp }, answersPort: number, reversed: number[]): Promise<{ devServer?: string; vetUrl: string }> {
  const native = cfg.native!;
  const { device } = t;
  // Both platforms reach it as this machine's loopback: Android through adb reverse.
  const vetUrl = `http://127.0.0.1:${answersPort}`;
  if (o.platform === 'android') {
    steadyAndroid(t.adb!, device);
    // A clean log, to read the app's crash from if the first launch fails.
    adb(t.adb!, ['-s', device, 'logcat', '-c']);
  } else steadyIos(device);

  let devServer: string | undefined;
  let port: number | undefined;
  if (!o.release) {
    const up = await ensure(cfg, deviceSpec(cfg), o.log);
    port = up.port;
    if (!up.warm) o.log('device dev server up');
  }
  if (o.platform === 'android') {
    // The emulator reaches this machine over adb rather than its own NAT (10.0.2.2), which degrades
    // after a few hours: a big streamed dev bundle arrives broken and requests start failing.
    for (const p of [...(port ? [port] : []), answersPort, ...(native.reverse ?? [])]) {
      reversed.push(p);
      adb(t.adb!, ['-s', device, 'reverse', `tcp:${p}`, `tcp:${p}`]);
    }
  }
  if (port) {
    o.log(`bundling for ${o.platform}…`);
    try {
      await warm(port, o.platform);
    } catch (e) {
      throw new Setup(`Metro on :${port} did not serve a ${o.platform} bundle (${(e as Error).message}). See ${join(cfg.stateDir, 'device-server.log')}.`);
    }
    // Android reaches Metro through `adb reverse`; the simulator shares this machine's network.
    devServer = o.platform === 'android' ? `http://localhost:${port}` : `http://127.0.0.1:${port}`;
  }
  return { devServer, vetUrl };
}

async function runFlows(cfg: Loaded, o: DeviceOptions, t: BuildTarget & { app: NativeApp }, s: RunState): Promise<Result[]> {
  const native = cfg.native!;
  const { device, app } = t;
  const { devServer, vetUrl } = await prepare(cfg, o, t, s.answers.port, s.reversed);

  const root = join(cfg.stateDir, 'device', o.platform);
  const flowDir = join(root, 'flows');
  const outDir = join(root, 'out');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const all = flowFiles(cfg);
  const { names, left } = deviceFlows(all, o.flows, o.platform);
  if (left.length) o.log(`left out on ${o.platform} (their # platforms: header): ${left.join(', ')}`);
  const baselines = resolve(cfg.appDir, native.baselines ?? join(cfg.flows ?? 'flows', 'baselines'));
  const mt: MaestroTarget = { ...app, devServer, ready: native.ready, platform: o.platform, flowDir, vetUrl, baselines: { dir: baselines, record: !!o.record, threshold: native.threshold ?? 97 } };
  const files = maestroFiles(Object.fromEntries(names.map((n) => [n, parseFlow(all[n]).lines])), mt);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(flowDir, f)), { recursive: true });
    writeFileSync(join(flowDir, f), text);
  }
  const extra = o.flows.length || !native.maestro ? [] : handWritten(resolve(cfg.appDir, native.maestro));
  const flowsToRun = [...names.map((n) => join(flowDir, `${n}.yaml`)), ...extra];
  if (!flowsToRun.length) {
    o.log(`no flows to run on ${o.platform}`);
    return [];
  }

  // What hand-written flows need to start the same build the same way.
  const params: Record<string, string> = {
    ...s.env,
    VET_PLATFORM: o.platform,
    APP_ID: app.appId,
    APP_SCHEME: app.scheme,
    DEV_SERVER: devServer ?? '',
    DEV_CLIENT_LINK: devServer ? devClientLink(app.slug, devServer) : '',
    VET_READY: native.ready,
    VET_URL: vetUrl,
    RECORD_BASELINES: String(!!o.record),
  };
  const junit = join(root, 'report.xml');
  const args = ['--device', device, 'test', '--format', 'junit', '--output', junit, '--test-output-dir', outDir, ...Object.entries(params).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...flowsToRun];
  o.log(`maestro: ${flowsToRun.length} flow(s) on ${o.platform} ${device} (${o.release ? 'release build' : `dev build from ${devServer}`})`);
  const p = Bun.spawn([s.maestro, ...args], {
    cwd: cfg.appDir,
    env: { ...process.env, ...(s.javaHome ? { JAVA_HOME: s.javaHome } : {}), MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const log: string[] = [];
  let heard = Date.now();
  const pump = async (st: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const chunk of st) {
      const text = dec.decode(chunk);
      heard = Date.now();
      log.push(text);
      if (o.stream) process.stdout.write(text);
    }
  };
  // A flow stuck waiting, or a wedged adb under Maestro, otherwise hangs the run silently.
  const idle = Number(process.env.VET_MAESTRO_IDLE_MS) || (native.idleMinutes ?? 5) * 60_000;
  let stalled = false;
  const watchdog = setInterval(() => {
    if (Date.now() - heard < idle) return;
    stalled = true;
    clearInterval(watchdog);
    killTree(p.pid);
  }, Math.min(1000, idle));
  try {
    await Promise.all([pump(p.stdout), pump(p.stderr), p.exited]);
  } finally {
    clearInterval(watchdog);
  }
  const text = log.join('');
  writeFileSync(join(root, 'maestro.log'), text);
  const flowNames = flowsToRun.map((f) => basename(f).replace(/\.ya?ml$/, ''));
  if (stalled) return stalledResults(o.platform, flowNames, text, idle, join(root, 'maestro.log'));

  if (o.record) {
    const n = collectBaselines(outDir, baselines, o.log, cfg.appDir);
    o.log(`recorded ${n} baseline(s) in ${relative(cfg.appDir, baselines)}/${o.platform}: look at each before committing it`);
  }

  const cases = existsSync(junit) ? readJunit(readFileSync(junit, 'utf8')) : [];
  const crash = o.platform === 'android' && !cases.every((c) => c.ok) ? logcatHint(t.adb!, device, o.platform) : undefined;
  if (cases.length === 0) {
    return [{ name: `device ${o.platform}`, ok: false, ms: Date.now() - s.started, findings: [], failing: 1, output: `${crash ? `${crash}\n` : ''}maestro exited ${p.exitCode} without a report. Its log: ${join(root, 'maestro.log')}\n${text.trim().split('\n').slice(-30).join('\n')}` }];
  }
  return cases.map((c) => ({
    name: `device ${o.platform} ${c.name}`,
    ok: c.ok,
    ms: c.ms,
    findings: [],
    failing: c.ok ? 0 : 1,
    output: c.ok ? undefined : `${crash ? `${crash}\n    ` : ''}${c.failure}\n    Maestro's screenshots and logs: ${outDir}`,
  }));
}

function killTree(pid: number) {
  for (const k of [...processTree(pid)].reverse()) {
    try {
      process.kill(k, 'SIGKILL');
    } catch {
      // Gone.
    }
  }
}

/**
 * The results of a run vet stopped: the flows Maestro reported done (its `[Passed] <name>` lines),
 * then the one it was on, failed, saying so.
 */
export function stalledResults(platform: Platform, flows: string[], text: string, idle: number, logFile: string): Result[] {
  const done = new Map<string, boolean>();
  for (const m of text.matchAll(/\[(Passed|Failed|Skipped|Warning)\]\s+(.+?)\s+\(/g)) done.set(m[2].trim(), m[1] !== 'Failed');
  const results: Result[] = [...done].map(([name, ok]) => ({ name: `device ${platform} ${name}`, ok, ms: 0, findings: [], failing: ok ? 0 : 1, output: ok ? undefined : `failed (vet stopped the run later; see ${logFile})` }));
  const at = flows.find((f) => !done.has(f));
  const rest = at ? flows.slice(flows.indexOf(at) + 1).filter((f) => !done.has(f)) : [];
  const mins = idle >= 60_000 ? `${Math.round(idle / 60_000)} min` : `${Math.round(idle / 1000)} s`;
  results.push({
    name: `device ${platform} ${at ?? '(run)'}`,
    ok: false,
    ms: idle,
    findings: [],
    failing: 1,
    output: `Maestro printed nothing for ${mins}${at ? ` on flow ${at}` : ''}, so vet stopped it (native.idleMinutes sets the limit).${rest.length ? ` Not run: ${rest.join(', ')}.` : ''}\n    Its log: ${logFile}`,
  });
  return results;
}

export { Setup as DeviceSetupError };

