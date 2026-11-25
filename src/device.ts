// `vet device ios|android`: the .flow files (and any hand-written Maestro flows) on a simulator or
// emulator, with Maestro. Unix only: macOS for iOS, macOS or Linux (WSL included) for Android.
//
// The run: find Maestro and a Java it accepts, find the booted device, run the app's `before` hook,
// steady the device (frozen status bar, no animations, the soft keyboard), start or reuse Metro for
// the dev build and bundle once before the app asks, write the flows as Maestro YAML, run them in
// one `maestro test`, and read each flow's result back from its JUnit report.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import type { Loaded, NativeApp } from './config';
import { maestroFiles, type MaestroTarget, type Platform } from './maestro';
import { flowFiles } from './plan';
import type { Result } from './run';
import { deviceSpec, ensure } from './server';
import { parseFlow } from './steps';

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
}

class Setup extends Error {}

const has = (cmd: string, args: string[] = ['--version']) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const out = (cmd: string, args: string[]) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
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
  for (const root of ['/Library/Java/JavaVirtualMachines', '/usr/lib/jvm', join(homedir(), '.sdkman/candidates/java')]) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root)) candidates.push(join(root, d), join(root, d, 'Contents', 'Home'));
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

/** adb from PATH, or from the SDK where Android Studio puts it. */
export function findAdb(): string {
  if (has('adb', ['version'])) return 'adb';
  const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), 'Library/Android/sdk'), join(homedir(), 'Android/Sdk')];
  for (const sdk of sdks) if (sdk && existsSync(join(sdk, 'platform-tools', 'adb'))) return join(sdk, 'platform-tools', 'adb');
  throw new Setup('adb was not found. Install the Android SDK platform-tools (Android Studio → SDK Manager) and put platform-tools on PATH, or set ANDROID_HOME.');
}

/** Serials of the Android devices adb can drive. */
export const androidDevices = (adb: string) =>
  out(adb, ['devices']).split('\n').slice(1).map((l) => /^(\S+)\tdevice\s*$/.exec(l)?.[1]).filter((s): s is string => !!s);

/** UDIDs of the booted iOS simulators. */
export function iosSimulators(): string[] {
  const json = out('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  if (!json) return [];
  const { devices } = JSON.parse(json) as { devices: Record<string, { udid: string; state: string }[]> };
  return Object.values(devices).flat().filter((d) => d.state === 'Booted').map((d) => d.udid);
}

function pickDevice(o: DeviceOptions, adb: string | undefined): string {
  const up = o.platform === 'android' ? androidDevices(adb!) : iosSimulators();
  if (o.device) {
    if (!up.includes(o.device)) throw new Setup(`No ${o.platform} device "${o.device}" is up. Up: ${up.join(', ') || 'none'}`);
    return o.device;
  }
  if (up.length === 0) {
    throw new Setup(o.platform === 'android'
      ? 'No Android emulator or device is up. Start one: emulator -avd <name> (list them with emulator -list-avds), or Android Studio → Device Manager.'
      : 'No iOS simulator is booted. Boot one: open -a Simulator, or xcrun simctl boot "<device name>".');
  }
  if (up.length > 1) o.log(`${up.length} ${o.platform} devices up; using ${up[0]} (pick one with --device <id>)`);
  return up[0];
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
function steadyAndroid(adb: string, serial: string) {
  const sh = (...a: string[]) => spawnSync(adb, ['-s', serial, 'shell', ...a], { stdio: 'ignore' });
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
  spawnSync('xcrun', ['simctl', 'status_bar', udid, 'override', '--time', '9:41', '--batteryState', 'charged', '--batteryLevel', '100', '--wifiBars', '3', '--cellularBars', '4'], { stdio: 'ignore' });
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
 * Where the app's dev build answers `expect` steps for one run: it POSTs to /expect/<id>, and the
 * flow's script GETs the same path, held open until the answer comes (or 8 s pass).
 */
export function answerServer() {
  const answers = new Map<string, unknown>();
  const waiting = new Map<string, (a: unknown) => void>();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const id = decodeURIComponent(new URL(req.url).pathname.replace(/^\/expect\//, ''));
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
  const native = cfg.native;
  if (!native) throw new Setup('vet.config.ts has no `native` section, so vet does not know how to run the app on a device. See "Device runs" in vet\'s README.');
  if (process.platform === 'win32') throw new Setup('vet device runs from macOS or Linux (WSL included), not Windows.');
  if (o.platform === 'ios' && process.platform !== 'darwin') throw new Setup('iOS simulators need macOS (Xcode). From Linux, run Android, or the iOS flows on a Mac or an EAS Workflow.');
  const maestro = findMaestro();
  const javaHome = findJavaHome();
  if (!javaHome && !/version "(1[7-9]|[2-9]\d)/.test(spawnSync('java', ['-version'], { encoding: 'utf8' }).stderr ?? '')) {
    throw new Setup('Maestro needs Java 17 or newer, and none was found. Install a JDK 17+ (macOS: brew install openjdk@17; Ubuntu: sudo apt install openjdk-17-jdk), or set JAVA_HOME to one.');
  }
  const adb = o.platform === 'android' ? findAdb() : undefined;
  const device = pickDevice(o, adb);
  const app = await nativeApp(cfg, o.platform, !!o.release);
  const started = Date.now();
  const env = { ...native.env };

  if (native.before) {
    o.log(`before: ${native.before.join(' ')}`);
    const r = spawnSync(native.before[0], native.before.slice(1), { cwd: cfg.appDir, stdio: o.stream ? 'inherit' : 'pipe', encoding: 'utf8', env: { ...process.env, ...env, VET_PLATFORM: o.platform } });
    if (r.status !== 0) return [{ name: 'device before', ok: false, ms: Date.now() - started, findings: [], failing: 1, output: `${native.before.join(' ')} exited ${r.status}\n${(r.stdout ?? '') + (r.stderr ?? '')}`.trim() }];
  }

  const port = deviceSpec(cfg).port;
  const answers = answerServer();
  // Both platforms reach it as this machine's loopback: Android through adb reverse.
  const vetUrl = `http://127.0.0.1:${answers.port}`;
  if (o.platform === 'android') {
    steadyAndroid(adb!, device);
    // The emulator reaches this machine over adb rather than its own NAT (10.0.2.2), which degrades
    // after a few hours: a big streamed dev bundle arrives broken and requests start failing.
    for (const p of [...(o.release ? [] : [port]), answers.port, ...(native.reverse ?? [])]) spawnSync(adb!, ['-s', device, 'reverse', `tcp:${p}`, `tcp:${p}`], { stdio: 'ignore' });
  } else steadyIos(device);

  let devServer: string | undefined;
  if (!o.release) {
    const { warm: was } = await ensure(cfg, deviceSpec(cfg), o.log);
    if (!was) o.log('device dev server up');
    o.log(`bundling for ${o.platform}…`);
    try {
      await warm(port, o.platform);
    } catch (e) {
      throw new Setup(`Metro on :${port} did not serve a ${o.platform} bundle (${(e as Error).message}). See ${join(cfg.stateDir, 'device-server.log')}.`);
    }
    // Android reaches Metro through `adb reverse`; the simulator shares this machine's network.
    devServer = o.platform === 'android' ? `http://localhost:${port}` : `http://127.0.0.1:${port}`;
  }

  const root = join(cfg.stateDir, 'device', o.platform);
  const flowDir = join(root, 'flows');
  const outDir = join(root, 'out');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const all = flowFiles(cfg);
  const names = o.flows.length ? o.flows : Object.keys(all);
  for (const n of names) if (!all[n]) throw new Setup(`No flow "${n}". Flows: ${Object.keys(all).join(', ')}`);
  const baselines = resolve(cfg.appDir, native.baselines ?? join(cfg.flows ?? 'flows', 'baselines'));
  const target: MaestroTarget = { ...app, devServer, ready: native.ready, platform: o.platform, flowDir, vetUrl, baselines: { dir: baselines, record: !!o.record, threshold: native.threshold ?? 97 } };
  const files = maestroFiles(Object.fromEntries(names.map((n) => [n, parseFlow(all[n]).lines])), target);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(flowDir, f)), { recursive: true });
    writeFileSync(join(flowDir, f), text);
  }
  const extra = o.flows.length || !native.maestro ? [] : handWritten(resolve(cfg.appDir, native.maestro));
  const flowsToRun = [...names.map((n) => join(flowDir, `${n}.yaml`)), ...extra];

  // What hand-written flows need to start the same build the same way.
  const params: Record<string, string> = {
    ...env,
    VET_PLATFORM: o.platform,
    APP_ID: app.appId,
    APP_SCHEME: app.scheme,
    DEV_SERVER: devServer ?? '',
    DEV_CLIENT_LINK: devServer ? `exp+${app.slug}://expo-development-client/?url=${encodeURIComponent(devServer)}&disableOnboarding=1` : '',
    VET_READY: native.ready,
    VET_URL: vetUrl,
    RECORD_BASELINES: String(!!o.record),
  };
  const junit = join(root, 'report.xml');
  const args = ['--device', device, 'test', '--format', 'junit', '--output', junit, '--test-output-dir', outDir, ...Object.entries(params).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...flowsToRun];
  o.log(`maestro: ${flowsToRun.length} flow(s) on ${o.platform} ${device} (${o.release ? 'release build' : `dev build from ${devServer}`})`);
  const p = Bun.spawn([maestro, ...args], {
    cwd: cfg.appDir,
    env: { ...process.env, ...(javaHome ? { JAVA_HOME: javaHome } : {}), MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const log: string[] = [];
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const chunk of s) {
      const t = dec.decode(chunk);
      log.push(t);
      if (o.stream) process.stdout.write(t);
    }
  };
  await Promise.all([pump(p.stdout), pump(p.stderr), p.exited]);
  answers.stop();
  const text = log.join('');
  writeFileSync(join(root, 'maestro.log'), text);

  if (o.record) {
    const n = collectBaselines(outDir, baselines, o.log, cfg.appDir);
    o.log(`recorded ${n} baseline(s) in ${relative(cfg.appDir, baselines)}/${o.platform}: look at each before committing it`);
  }

  const cases = existsSync(junit) ? readJunit(readFileSync(junit, 'utf8')) : [];
  if (cases.length === 0) {
    return [{ name: `device ${o.platform}`, ok: false, ms: Date.now() - started, findings: [], failing: 1, output: `maestro exited ${p.exitCode} without a report. Its log: ${join(root, 'maestro.log')}\n${text.trim().split('\n').slice(-30).join('\n')}` }];
  }
  return cases.map((c) => ({
    name: `device ${o.platform} ${c.name}`,
    ok: c.ok,
    ms: c.ms,
    findings: [],
    failing: c.ok ? 0 : 1,
    output: c.ok ? undefined : `${c.failure}\n    Maestro's screenshots and logs: ${outDir}`,
  }));
}

export { Setup as DeviceSetupError };
