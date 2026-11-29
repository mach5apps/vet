// A dev build carries the native code it was built with; Metro only serves JavaScript. Add a native
// module after the build and the app crashes at launch ("Cannot find native module …"), so every
// flow fails at its first step, minutes each, saying nothing about why. So `vet device build`
// records the tree's native fingerprint (@expo/fingerprint, the hash EAS uses for runtime versions)
// beside the build, and every device run compares it with the tree's before the first flow.
//
// Where it is kept: on Android, on the device (/data/local/tmp/<appId>.fingerprint, the hash alone,
// and <appId>.installed beside it), since every
// checkout and worktree shares the one emulator; on iOS, in ~/.vet/fingerprints/<udid>/<appId>,
// since the simulator is on this machine and its app's data is wiped by every launch. Both note
// when the build was installed, so a build installed some other way afterwards isn't taken for it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { adb, adbTimeout } from './android';
import type { Loaded } from './config';
import type { Platform } from './maestro';
import { Setup } from './setup';

export interface BuildTarget {
  platform: Platform;
  /** adb serial or simulator UDID. */
  device: string;
  appId: string;
  /** adb, on Android. */
  adb?: string;
}

const HASHER = `// Written by vet: this tree's native fingerprint.
import { existsSync } from 'node:fs';
const m = await import('expo/fingerprint').catch(() => import('@expo/fingerprint'));
const own = ['js', 'cjs', 'mjs', 'ts'].some((e) => existsSync('fingerprint.config.' + e));
const opts = { silent: true };
// Without the app's own config, skip what never reaches the native build: package.json scripts and
// the app's version (or adding a script would ask for a rebuild).
if (!own && m.SourceSkips) opts.sourceSkips = m.SourceSkips.ExpoConfigVersions | m.SourceSkips.PackageJsonScriptsAll;
console.log(await m.createProjectHashAsync(process.cwd(), opts));
`;

export const buildCommand = (cfg: Loaded, p: Platform) => cfg.native?.build?.[p] ?? ['bunx', 'expo', `run:${p}`, '--no-bundler'];
export const rebuildHint = (p: Platform) => `vet device build ${p}`;

/** The tree's native fingerprint, or undefined when the app has no @expo/fingerprint (said in `log`). */
export function treeFingerprint(cfg: Loaded, log: (s: string) => void): string | undefined {
  // @expo/fingerprint runs node to read the Expo config, and without one leaves the config out of
  // the hash silently: the same tree would hash differently from different shells.
  if (spawnSync('node', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status !== 0) {
    throw new Setup('node is not on PATH, and @expo/fingerprint needs it to read the Expo config (and Gradle needs it to build). Put a Node 20+ on PATH.');
  }
  for (const e of ['js', 'cjs', 'mjs', 'ts']) {
    const f = join(cfg.appDir, `fingerprint.config.${e}`);
    if (existsSync(f) && !readFileSync(f, 'utf8').includes('PackageJsonScriptsAll')) {
      log(`note: ${f.slice(cfg.appDir.length + 1)} doesn't skip PackageJsonScriptsAll, so adding a package.json script counts as a native change`);
    }
  }
  const script = join(cfg.stateDir, 'fingerprint.mjs');
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(script, HASHER);
  // --no-install: the app's own @expo/fingerprint, never one bun fetches.
  const r = spawnSync(process.execPath, ['--no-install', script], { cwd: cfg.appDir, encoding: 'utf8', timeout: 120_000 });
  const hash = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  if (r.status === 0 && /^[0-9a-f]{16,}$/.test(hash)) return hash;
  if (/Cannot find (module|package)/.test(r.stderr ?? '')) {
    log("skipping the dev build check: the app doesn't have expo/fingerprint (it comes with expo 52+)");
    return undefined;
  }
  throw new Setup(`vet couldn't compute this tree's native fingerprint:\n${(r.stderr ?? '').trim().split('\n').slice(-10).join('\n')}`);
}

const onDevice = (appId: string) => `/data/local/tmp/${appId}.fingerprint`;
const installedOnDevice = (appId: string) => `/data/local/tmp/${appId}.installed`;
const iosRecord = (t: BuildTarget) => join(homedir(), '.vet', 'fingerprints', t.device, t.appId);

/** When the build on the device was installed, or undefined when it isn't installed. */
function installed(t: BuildTarget): string | undefined {
  if (t.platform === 'android') {
    const dump = adb(t.adb!, ['-s', t.device, 'shell', 'dumpsys', 'package', t.appId]).out;
    if (!dump.includes(`Package [${t.appId}]`)) return undefined;
    return /lastUpdateTime=([^\r\n]+)/.exec(dump)?.[1]?.trim() ?? 'installed';
  }
  const r = spawnSync('xcrun', ['simctl', 'get_app_container', t.device, t.appId, 'app'], { encoding: 'utf8', timeout: 20_000 });
  const app = (r.stdout ?? '').trim();
  if (r.status !== 0 || !app) return undefined;
  return buildIdentity(app);
}

/**
 * Which build an iOS app bundle is: a hash of its Info.plist, executable and (in a debug build)
 * the `.debug.dylib` holding the code. Not the install time: Maestro's clearState reinstalls the
 * same .app on iOS, and that must not read as a new build.
 */
export function buildIdentity(app: string): string {
  const plist = join(app, 'Info.plist');
  if (!existsSync(plist)) return 'installed';
  // plutil reads binary plists (a real build's); off macOS it's missing, and an XML plist is read as text.
  const exe =
    spawnSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', plist], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim() ||
    /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(plist, 'utf8'))?.[1];
  const h = createHash('sha256');
  for (const f of [plist, ...(exe ? [join(app, exe), join(app, `${exe}.debug.dylib`)] : [])]) if (existsSync(f)) h.update(readFileSync(f));
  return `sha256:${h.digest('hex').slice(0, 32)}`;
}

function readRecord(t: BuildTarget): { hash: string; installed?: string } | undefined {
  if (t.platform === 'android') {
    const cat = (f: string) => adb(t.adb!, ['-s', t.device, 'shell', `cat ${f} 2>/dev/null`]).out.trim();
    // The hash file alone is what food-journal's scripts/e2e/devbuild.ts wrote: no install time.
    const hash = cat(onDevice(t.appId));
    return hash ? { hash, installed: cat(installedOnDevice(t.appId)) || undefined } : undefined;
  }
  const [hash, ...rest] = (existsSync(iosRecord(t)) ? readFileSync(iosRecord(t), 'utf8') : '').trim().split('\n');
  return hash ? { hash: hash.trim(), installed: rest.join('\n').trim() || undefined } : undefined;
}

export function recordFingerprint(cfg: Loaded, t: BuildTarget, log: (s: string) => void): void {
  const hash = treeFingerprint(cfg, log);
  if (!hash) return;
  const when = installed(t);
  if (!when) throw new Setup(`${t.appId} isn't installed on ${t.device}: build it with ${rebuildHint(t.platform)}`);
  if (t.platform === 'android') {
    const put = (f: string, v: string) => adb(t.adb!, ['-s', t.device, 'shell', `echo '${v.replace(/'/g, '')}' > ${f}`]).ok;
    if (!put(onDevice(t.appId), hash) || !put(installedOnDevice(t.appId), when)) throw new Setup(`vet couldn't write ${onDevice(t.appId)} on ${t.device}.`);
  } else {
    mkdirSync(dirname(iosRecord(t)), { recursive: true });
    writeFileSync(iosRecord(t), `${hash}\n${when}`);
  }
  log(`recorded the native fingerprint ${hash.slice(0, 12)} for ${t.appId} on ${t.device}`);
}

/** Stops the run, in seconds, when the dev build on the device wasn't built from this tree's native code. */
export function checkFingerprint(cfg: Loaded, t: BuildTarget, log: (s: string) => void): void {
  const rebuild = `Rebuild it: ${rebuildHint(t.platform)} (or, for a build made from this tree some other way, vet device record ${t.platform})`;
  const when = installed(t);
  if (!when) throw new Setup(`The dev build (${t.appId}) isn't installed on ${t.device}. Build it: ${rebuildHint(t.platform)}`);
  const rec = readRecord(t);
  const tree = treeFingerprint(cfg, log);
  if (!tree) return;
  if (!rec) throw new Setup(`The dev build on ${t.device} has no recorded native fingerprint, so it may predate this tree's native code. ${rebuild}`);
  if (rec.hash !== tree) {
    throw new Setup(`The dev build on ${t.device} predates this tree's native code: it was built from ${rec.hash.slice(0, 12)}, and this tree is ${tree.slice(0, 12)} (a native module or config plugin changed). ${rebuild}`);
  }
  if (rec.installed && rec.installed !== when) {
    throw new Setup(`${t.appId} on ${t.device} was reinstalled after vet recorded its native fingerprint, so vet can't tell what it was built from. ${rebuild}`);
  }
  log(`the dev build matches this tree's native code (${tree.slice(0, 12)})`);
}

/** `vet device build <platform>`: the app's build command, then the fingerprint recorded. */
export function build(cfg: Loaded, t: BuildTarget, log: (s: string) => void, stream: boolean): number {
  const cmd = buildCommand(cfg, t.platform);
  log(`build: ${cmd.join(' ')}`);
  const env = { ...process.env, ...cfg.native?.build?.env, ...(t.platform === 'android' ? { ANDROID_SERIAL: t.device } : {}) };
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: cfg.appDir, stdio: stream ? 'inherit' : 'pipe', encoding: 'utf8', env });
  if (r.status !== 0) {
    if (!stream) log(`${(r.stdout ?? '') + (r.stderr ?? '')}`.trim().split('\n').slice(-30).join('\n'));
    log(`the build exited ${r.status}`);
    return r.status ?? 1;
  }
  recordFingerprint(cfg, t, log);
  return 0;
}

export const logcatHint = (bin: string, serial: string, p: Platform): string | undefined => {
  try {
    const log = adb(bin, ['-s', serial, 'logcat', '-d', '-t', '5000'], adbTimeout()).out;
    const m = /Cannot find native module '([^']+)'/.exec(log);
    if (m) return `The app crashed at launch: "Cannot find native module '${m[1]}'". The dev build predates this tree's native code. Rebuild it: ${rebuildHint(p)}`;
  } catch {
    // A hint, nothing more.
  }
  return undefined;
};
