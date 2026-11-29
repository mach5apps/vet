// Android tooling for `vet device android`: the SDK, adb with a time limit on every call, an adb
// server that starts on WSL, and an emulator booted when no device is up.
//
// Nothing here waits without a limit. A wedged adb server (on WSL, a server stuck scanning USB that
// isn't there, or one blocked on `adb reverse` forwards to servers that have stopped) otherwise
// hangs every call silently.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { Setup } from './setup';

export const isWsl = () => !!process.env.WSL_DISTRO_NAME || /microsoft/i.test(safeRead('/proc/version'));

function safeRead(f: string): string {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return '';
  }
}

/** How long one adb call may take (VET_ADB_TIMEOUT_MS overrides it). `install` gets longer. */
export const adbTimeout = () => Number(process.env.VET_ADB_TIMEOUT_MS) || 15_000;

/** Android SDKs on this machine (Linux or macOS), first the one the environment names. */
export function sdks(): string[] {
  const all = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), 'Library/Android/sdk'), join(homedir(), 'Android/Sdk')];
  return [...new Set(all.filter((s): s is string => !!s && existsSync(s)))];
}

/** On WSL, the Windows Android SDKs: the emulator runs there, and WSL can start it. */
export function windowsSdks(): string[] {
  if (!isWsl() || !existsSync('/mnt/c/Users')) return [];
  return readdirSync('/mnt/c/Users').map((u) => `/mnt/c/Users/${u}/AppData/Local/Android/Sdk`).filter((d) => existsSync(d));
}

/** adb from PATH, or from the SDK where Android Studio puts it. */
export function findAdb(): string {
  // Found, not run: `adb version` would start nothing, but a wedged setup is for adbServer to report.
  for (const dir of (process.env.PATH ?? '').split(delimiter)) if (dir && existsSync(join(dir, 'adb'))) return join(dir, 'adb');
  for (const sdk of sdks()) if (existsSync(join(sdk, 'platform-tools', 'adb'))) return join(sdk, 'platform-tools', 'adb');
  throw new Setup(`adb was not found. Install the Android SDK platform-tools (Android Studio → SDK Manager) and put platform-tools on PATH, or set ANDROID_HOME.${noSdk()}`);
}

const noSdk = () => {
  if (sdks().length || windowsSdks().length) return '';
  const where = `ANDROID_HOME, ANDROID_SDK_ROOT, ~/Android/Sdk, ~/Library/Android/sdk${isWsl() ? ', or the Windows SDK under /mnt/c/Users/*/AppData/Local/Android/Sdk' : ''}`;
  return `\nNo Android SDK was found at all (${where}): install Android Studio first.`;
};

export function hungAdb(args: string[], ms: number): Setup {
  return new Setup(
    `adb didn't answer \`adb ${args.join(' ')}\` in ${Math.round(ms / 1000)} s: its server is wedged.\n` +
      '  Run `adb kill-server`, then run again.\n' +
      (isWsl() ? '  On WSL, also stop a Windows adb that holds port 5037: taskkill.exe /F /IM adb.exe\n' : '') +
      "  (A run that didn't tear down leaves `adb reverse` forwards to stopped servers, which block adb for minutes at a time. vet removes them after every run and on `vet server stop`.)",
  );
}

/** One adb call, under a time limit: a wedged server throws `Setup` instead of hanging. */
export function adb(bin: string, args: string[], timeout = adbTimeout()): { ok: boolean; out: string } {
  const r = spawnSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || (r.status === null && r.signal)) throw hungAdb(args, timeout);
  return { ok: r.status === 0, out: r.stdout ?? '' };
}

/**
 * Android 17 (SDK 37) blocks a debug build's traffic to Metro until the app holds this, and the dev
 * launcher asks for it in a dialog over the app at launch. Clearing the app's data (both drivers do,
 * before each flow) revokes it, so it is granted again after every clear.
 */
export const LOCAL_NETWORK = 'android.permission.ACCESS_LOCAL_NETWORK';

/** Grants LOCAL_NETWORK to the app. Older Android has no such permission and refuses: that's fine. */
export const grantLocalNetwork = (bin: string, serial: string, appId: string) => adb(bin, ['-s', serial, 'shell', 'pm', 'grant', appId, LOCAL_NETWORK]);

/** Serials of the Android devices adb can drive (an `unauthorized` or `offline` one isn't). */
export const devices = (bin: string, timeout?: number) =>
  adb(bin, ['devices'], timeout).out.split('\n').slice(1).map((l) => /^(\S+)\tdevice\s*$/.exec(l)?.[1]).filter((s): s is string => !!s);

/**
 * Makes sure an adb server answers, in seconds. `adb start-server` can hang forever on WSL: the
 * server it forks waits on a USB scan that never ends (there's no /dev/bus/usb). A server started
 * in the foreground (`adb nodaemon server`), detached from vet, doesn't, and Maestro works with it.
 */
export async function adbServer(bin: string, stateDir: string, log: (s: string) => void): Promise<void> {
  const quick = Math.min(5000, adbTimeout());
  try {
    devices(bin, quick);
    return;
  } catch (e) {
    if (!(e instanceof Setup)) throw e;
  }
  if (isWsl()) {
    const tasks = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq adb.exe', '/NH'], { encoding: 'utf8', timeout: 5000 }).stdout ?? '';
    if (/adb\.exe/i.test(tasks)) log('a Windows adb.exe is running and may hold port 5037; if adb still hangs, stop it: taskkill.exe /F /IM adb.exe');
  }
  log(`adb didn't answer in ${quick / 1000} s; starting its server again, in the foreground and detached`);
  spawnSync(bin, ['kill-server'], { stdio: 'ignore', timeout: quick });
  mkdirSync(stateDir, { recursive: true });
  const out = openSync(join(stateDir, 'adb-server.log'), 'a');
  spawn(bin, ['nodaemon', 'server'], { detached: true, stdio: ['ignore', out, out] }).unref();
  const wait = Math.min(10_000, 2 * adbTimeout());
  const deadline = Date.now() + wait;
  while (Date.now() < deadline) {
    await Bun.sleep(Math.min(1000, wait / 4));
    try {
      devices(bin, quick);
      return;
    } catch (e) {
      if (!(e instanceof Setup)) throw e;
    }
  }
  throw hungAdb(['devices'], quick * 2 + wait);
}

/** The emulator: the SDK's, or on WSL the Windows one (run from a Windows directory). */
export function findEmulator(): { bin: string; windows: boolean } | undefined {
  for (const sdk of sdks()) if (existsSync(join(sdk, 'emulator', 'emulator'))) return { bin: join(sdk, 'emulator', 'emulator'), windows: false };
  for (const sdk of windowsSdks()) if (existsSync(join(sdk, 'emulator', 'emulator.exe'))) return { bin: join(sdk, 'emulator', 'emulator.exe'), windows: true };
  return undefined;
}

// A Windows program started from WSL runs from a Windows directory, or it warns about the UNC path.
const emulatorCwd = (e: { windows: boolean }) => (e.windows ? '/mnt/c' : undefined);

export function listAvds(e: { bin: string; windows: boolean }): string[] {
  const r = spawnSync(e.bin, ['-list-avds'], { encoding: 'utf8', cwd: emulatorCwd(e), timeout: 20_000 });
  return (r.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !/^(INFO|WARNING|ERROR)\b/.test(s));
}

/** The AVD's RAM in MB, from its config.ini (`hw.ramSize`: 6144, 6144M or 6G). */
export function avdRamMb(avd: string, windows: boolean): number | undefined {
  const homes = windows
    ? existsSync('/mnt/c/Users') ? readdirSync('/mnt/c/Users').map((u) => `/mnt/c/Users/${u}/.android/avd`) : []
    : [process.env.ANDROID_AVD_HOME, join(homedir(), '.android', 'avd')].filter((s): s is string => !!s);
  for (const h of homes) {
    const ini = safeRead(join(h, `${avd}.avd`, 'config.ini'));
    const m = /^hw\.ramSize\s*=\s*(\d+)\s*([MG]?)/im.exec(ini);
    if (m) return Number(m[1]) * (m[2].toUpperCase() === 'G' ? 1024 : 1);
  }
  return undefined;
}

/** Boot to the home screen: an emulator answers adb well before Android has finished starting. */
const booted = (bin: string, serial: string) => adb(bin, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 10_000).out.trim() === '1';

/**
 * Boots an AVD and waits until Android has finished booting. The AVD is `wanted` (native.android.avd
 * or VET_AVD), else the first there is. `-no-snapshot-save`: every run starts from the same snapshot.
 */
export async function bootAvd(bin: string, wanted: string | undefined, stateDir: string, log: (s: string) => void): Promise<string> {
  const e = findEmulator();
  if (!e) {
    throw new Setup(
      `No Android device is up, and vet found no emulator to start one.${noSdk() || ` Install the Android Emulator (Android Studio → SDK Manager → SDK Tools)${isWsl() ? ' in the Windows Android Studio' : ''}, or start a device yourself.`}`,
    );
  }
  const avds = listAvds(e);
  const avd = wanted ?? avds[0];
  if (!avd) throw new Setup('No Android device is up, and there is no AVD to boot. Make one in Android Studio → Device Manager (Pixel, 4 GB of RAM or more).');
  if (!avds.includes(avd)) throw new Setup(`No AVD named "${avd}" (native.android.avd or VET_AVD). These exist: ${avds.join(', ') || 'none'}`);
  const ram = avdRamMb(avd, e.windows);
  if (ram !== undefined && ram < 4096) {
    log(`warning: ${avd} has ${ram} MB of RAM. Below 4096 a dev build loads so slowly that Android kills it at launch ("failed to complete startup"), and every flow fails. Raise it: Device Manager → Edit → Advanced → RAM, 6 GB.`);
  }
  log(`no Android device is up; booting ${avd}${e.windows ? ' (the Windows emulator)' : ''}`);
  mkdirSync(stateDir, { recursive: true });
  const out = openSync(join(stateDir, 'emulator.log'), 'w');
  const child = spawn(e.bin, ['-avd', avd, '-no-snapshot-save', '-no-boot-anim'], { cwd: emulatorCwd(e), detached: true, stdio: ['ignore', out, out] });
  let exited: number | null = null;
  child.on('exit', (code) => {
    exited = code ?? -1;
  });
  child.unref();
  const limit = Number(process.env.VET_BOOT_TIMEOUT_MS) || 240_000;
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    await Bun.sleep(2000);
    if (exited !== null) throw new Setup(`The emulator exited (${exited}) before ${avd} booted. Its log: ${join(stateDir, 'emulator.log')}`);
    for (const serial of devices(bin)) if (booted(bin, serial)) {
      log(`${avd} is up: ${serial}`);
      return serial;
    }
  }
  throw new Setup(
    `${avd} didn't finish booting in ${limit / 1000} s. Its log: ${join(stateDir, 'emulator.log')}` +
      (e.windows ? '\nOn WSL, check mirrored networking (networkingMode=mirrored in .wslconfig), so the Linux adb sees the Windows emulator.' : ''),
  );
}

/** A directory holding a `node`, for tools that need one (Gradle, @expo/fingerprint) when PATH has none. */
export function findNodeDir(): string | undefined {
  if (spawnSync('node', ['--version'], { stdio: 'ignore', timeout: 10_000 }).status === 0) return undefined;
  const h = homedir();
  const versions = (root: string, sub: string) =>
    existsSync(root) ? readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((v) => join(root, v, sub)) : [];
  // A Node unpacked by hand (~/.local/share/node-24), as a JDK often is: a fresh shell may not have it on PATH.
  const unpacked = [join(h, '.local/share'), join(h, '.local/lib'), '/opt'].flatMap((root) =>
    existsSync(root) ? readdirSync(root).filter((d) => /^node(-|js|$)/i.test(d)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((d) => join(root, d, 'bin')) : [],
  );
  const dirs = [
    ...unpacked,
    ...versions(join(h, '.nvm/versions/node'), 'bin'),
    ...versions(join(h, '.local/share/fnm/node-versions'), 'installation/bin'),
    ...versions(join(h, '.local/share/mise/installs/node'), 'bin'),
    join(h, '.volta/bin'),
    join(h, '.local/bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
  return dirs.find((d) => existsSync(join(d, 'node')));
}

/**
 * What the tools vet starts need and a fresh shell may lack: ANDROID_HOME (Gradle fails "SDK
 * location not found" without it) and a node on PATH (a Gradle daemon started without one fails
 * "Process 'command node' finished with exit 1"). Returns what it set, to say so.
 */
export function completeEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const set: string[] = [];
  if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT && sdks()[0]) {
    env.ANDROID_HOME = sdks()[0];
    set.push(`ANDROID_HOME=${env.ANDROID_HOME}`);
  }
  const node = findNodeDir();
  if (node) {
    env.PATH = `${node}${delimiter}${env.PATH ?? ''}`;
    set.push(`PATH+=${node} (for node)`);
  }
  return set;
}
