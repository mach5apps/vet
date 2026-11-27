#!/usr/bin/env bun
// Benchmarks vet's two device drivers on one emulator or simulator: Maestro (the default) against
// agemu (agentic-emulator). Run it from an app's directory, on a machine with a real device stack:
// a Mac (iOS or Android), Linux with /dev/kvm (Android), or WSL2 with nested virtualization
// (Android, inside WSL). Cloud containers can't: they have no Simulator and no KVM.
//
//   bun node_modules/@mach5apps/vet/bench/device-drivers.ts android            # or ios
//   bun node_modules/@mach5apps/vet/bench/device-drivers.ts android --rounds 3 --flows a,b --skip-build
//
// What it does: checks the tools; makes and boots an agemu device (`agemu-vet`) unless one is up (a
// new Android device prepares once, 7-8 minutes); installs the dev build on it (`vet device build`);
// times the basic operations both ways (screenshot, reading the screen, one more step inside a running
// session); then runs the same flows with `vet device <platform> --driver maestro` and `--driver agemu`,
// alternating, `--rounds` times. It writes .vet/device-bench.md and .vet/device-bench.json: paste the
// .md into the thread or the PR.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findAgemu } from '../src/agemu';
import { findAdb } from '../src/android';
import { loadConfig } from '../src/config';
import { findMaestro, iosSimulators, nativeApp } from '../src/device';
import { flowFiles } from '../src/plan';

const [platform = ''] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flag = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const has = (k: string) => process.argv.includes(`--${k}`);
if (platform !== 'android' && platform !== 'ios') {
  console.error('usage: device-drivers.ts android|ios [--rounds N] [--flows a,b] [--n 20] [--skip-build] [--device <agemu name>]');
  process.exit(2);
}
const ROUNDS = Number(flag('rounds') ?? 2);
const N = Number(flag('n') ?? 20);
const NAME = flag('device') ?? 'agemu-vet';

const fail = (msg: string): never => {
  console.error(`\n✗ ${msg}`);
  process.exit(2);
};
const run = (cmd: string[], opts: { timeout?: number; cwd?: string; env?: Record<string, string> } = {}) => {
  const t = performance.now();
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: opts.timeout ?? 600_000, cwd: opts.cwd, env: { ...process.env, ...opts.env }, maxBuffer: 64 * 2 ** 20 });
  return { ok: r.status === 0, ms: performance.now() - t, out: (r.stdout ?? '') + (r.stderr ?? '') };
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Number.NaN;
const fmt = (ms: number) => (Number.isNaN(ms) ? '-' : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`);
const step = (s: string) => console.log(`\n▸ ${s}`);

// ---------- 1. Tools ----------
step('checking the tools');
const cfg = await loadConfig(process.cwd());
const native = cfg.native ?? fail('This app has no `native` section in vet.config.ts, so vet has no device runs to compare.');
const agemu = findAgemu() ?? fail('agemu is not installed: npm install -g agentic-emulator (or curl -fsSL https://raw.githubusercontent.com/piotr-graczyk-dev/agentic-emulator/main/install.sh | sh)');
let maestro = '';
try {
  maestro = findMaestro();
} catch (e) {
  fail((e as Error).message);
}
if (platform === 'android' && process.platform === 'linux' && !existsSync('/dev/kvm')) {
  fail(
    'No /dev/kvm here, so agemu cannot boot its own Android emulator. On WSL2: turn on nested virtualization ' +
      '(Windows 11; in %UserProfile%\\.wslconfig under [wsl2]: nestedVirtualization=true, then wsl --shutdown) and install ' +
      "the Linux Android SDK inside WSL. agemu's Windows build is a preview (taps and the UI tree unverified on Windows), so this script doesn't use it.",
  );
}
const doctor = run([agemu, 'doctor', '--platform', platform]);
console.log(doctor.out.trim());
if (!doctor.ok) fail('agemu doctor found something missing: fix what it lists, then run again.');
const adbBin = platform === 'android' ? findAdb() : undefined;

// ---------- 2. The agemu device ----------
type Dev = { id: string; name: string; platform: string; state: string };
const devs = () => JSON.parse(run([agemu, 'devices', '--json']).out || '[]') as Dev[];
let dev = devs().find((d) => d.platform === platform && (d.name === NAME || d.state === 'booted'));
if (!dev) {
  step(`making ${NAME} (agemu create --platform ${platform})`);
  const c = run([agemu, 'create', '--platform', platform, '--name', NAME.replace(/^agemu-/, '')]);
  if (!c.ok) fail(`agemu create failed:\n${c.out}`);
  dev = devs().find((d) => d.name === NAME) ?? fail(`agemu create made no ${NAME}`);
}
if (dev.state !== 'booted') {
  step(`booting ${dev.name} (a new Android device prepares its baseline once: 7-8 minutes)`);
  const b = run([agemu, 'boot', dev.name], { timeout: 30 * 60_000 });
  if (!b.ok) fail(`agemu boot failed:\n${b.out}`);
}
const agemuId = dev.id;
// vet's own id for the same device: the simulator's UDID, or the emulator's adb serial.
let vetId = agemuId.replace(/^ios:/, '');
if (platform === 'android') {
  const avd = agemuId.replace(/^android:/, '');
  const serials = run([adbBin!, 'devices']).out.split('\n').slice(1).map((l) => l.split('\t')[0]).filter((s) => s.startsWith('emulator-'));
  vetId = serials.find((s) => run([adbBin!, '-s', s, 'emu', 'avd', 'name']).out.split('\n')[0]?.trim() === avd) ?? fail(`adb sees no emulator running ${avd}. Emulators: ${serials.join(', ') || 'none'}`);
} else if (!iosSimulators().includes(vetId)) fail(`simctl shows ${vetId} not booted`);
console.log(`device: agemu ${agemuId} = vet --device ${vetId}`);

// ---------- 3. The dev build ----------
const vet = (args: string[], timeout = 60 * 60_000) => run(['bun', 'run', 'vet', ...args], { timeout });
if (!has('skip-build')) {
  step('building and installing the dev build (vet device build); --skip-build skips this next time');
  const b = vet(['device', 'build', platform, '--device', vetId]);
  if (!b.ok) fail(`vet device build failed:\n${b.out.split('\n').slice(-30).join('\n')}`);
}
const app = await nativeApp(cfg, platform, false);
const ready = native.ready;

// ---------- 4. Basic operations, on the app's first screen ----------
step('timing the basic operations');
// One driver run first: it starts Metro, launches the app and leaves it on its first screen.
const all = flowFiles(cfg);
const flows = flag('flows')?.split(',') ?? Object.keys(all).sort().slice(0, 5);
for (const f of flows) if (!all[f]) fail(`no flow ${f}. Flows: ${Object.keys(all).join(', ')}`);
vet(['device', platform, flows[0], '--device', vetId, '--driver', 'agemu', '--json']);
run([agemu, 'open', '-d', agemuId, `exp+${app.slug}://expo-development-client/?url=${encodeURIComponent(`http://${platform === 'android' ? 'localhost' : '127.0.0.1'}:${native.server?.port ?? 8082}`)}&disableOnboarding=1`, ...(ready ? ['--wait-id', ready, '--wait-timeout-ms', '60000'] : [])]);
const tmp = mkdtempSync(join(tmpdir(), 'vet-bench-'));
const times = (n: number, f: () => unknown) => Array.from({ length: n }, () => {
  const t = performance.now();
  f();
  return performance.now() - t;
});
const rows: [string, string, string][] = [];
const shotStd = platform === 'android'
  ? median(times(N, () => run([adbBin!, '-s', vetId, 'exec-out', 'screencap', '-p'])))
  : median(times(N, () => run(['xcrun', 'simctl', 'io', vetId, 'screenshot', join(tmp, 's.png')])));
const shotAg = median(times(N, () => run([agemu, 'screenshot', '-d', agemuId, '-o', join(tmp, 'a.png')])));
rows.push(['screenshot', `${fmt(shotStd)} (${platform === 'android' ? 'adb screencap' : 'simctl io'})`, fmt(shotAg)]);
const hierStd = median(times(3, () => run([maestro, '--device', vetId, 'hierarchy'])));
const uiAg = median(times(N, () => run([agemu, 'ui', '-d', agemuId, '--json'])));
rows.push(['read the screen', `${fmt(hierStd)} (maestro hierarchy)`, fmt(uiAg)]);
if (ready) {
  // Maestro's cost per step inside one session (as vet runs it): a flow of N+1 checks minus a flow of 1.
  const head = `appId: ${app.appId}\n---\n`;
  const check = `- assertVisible:\n    id: "${ready}"\n`;
  writeFileSync(join(tmp, 'one.yaml'), head + check);
  writeFileSync(join(tmp, 'many.yaml'), head + check.repeat(N + 1));
  const one = median(times(3, () => run([maestro, '--device', vetId, 'test', join(tmp, 'one.yaml')])));
  const many = median(times(3, () => run([maestro, '--device', vetId, 'test', join(tmp, 'many.yaml')])));
  const waitAg = median(times(N, () => run([agemu, 'wait', '-d', agemuId, '--id', ready, '--timeout-ms', '5000'])));
  rows.push([`one more "see ${ready}" step, in a running session (n=${N})`, fmt((many - one) / N), fmt(waitAg)]);
  rows.push(['starting a session (maestro test with 1 step)', fmt(one), '0 (agemu keeps its daemon up)']);
}

// ---------- 5. Whole flows, both drivers, alternating ----------
step(`running ${flows.length} flow(s) with each driver, ${ROUNDS} round(s): ${flows.join(', ')}`);
type FlowRun = { driver: string; round: number; total: number; flows: Record<string, { ok: boolean; ms: number; output?: string }> };
const runs: FlowRun[] = [];
for (let round = 1; round <= ROUNDS; round++) {
  for (const driver of round % 2 ? ['maestro', 'agemu'] : ['agemu', 'maestro']) {
    const r = vet(['device', platform, ...flows, '--device', vetId, '--driver', driver, '--json']);
    let parsed: { results?: { name: string; ok: boolean; ms: number; output?: string }[] } = {};
    try {
      parsed = JSON.parse(r.out.slice(r.out.indexOf('{')));
    } catch {}
    const per = Object.fromEntries((parsed.results ?? []).map((x) => [x.name.replace(`device ${platform} `, ''), { ok: x.ok, ms: x.ms, output: x.output?.split('\n')[0] }]));
    runs.push({ driver, round, total: r.ms, flows: per });
    const passed = Object.values(per).filter((x) => x.ok).length;
    console.log(`  round ${round} ${driver.padEnd(7)} ${fmt(r.ms).padStart(9)}  ${passed}/${flows.length} passed`);
  }
}
const totals = (d: string) => median(runs.filter((r) => r.driver === d).map((r) => r.total));
const flowRows = flows.map((f) => {
  const cell = (d: string) => {
    const xs = runs.filter((r) => r.driver === d).map((r) => r.flows[f]).filter(Boolean);
    const failed = xs.filter((x) => !x.ok);
    return `${fmt(median(xs.map((x) => x.ms)))}${failed.length ? ` (${failed.length}/${xs.length} failed: ${failed[0].output ?? ''})` : ''}`;
  };
  return `| ${f} | ${cell('maestro')} | ${cell('agemu')} |`;
});

// ---------- 6. Report ----------
const host = `${process.platform} ${process.arch}${process.env.WSL_DISTRO_NAME ? ` (WSL ${process.env.WSL_DISTRO_NAME})` : ''}`;
const ver = run([agemu, 'version']).out.trim().split('\n')[0];
const md = [
  `## vet device: Maestro vs agemu, ${platform} (${new Date().toISOString().slice(0, 16)}Z)`,
  '',
  `Host: ${host}. Device: ${agemuId} (vet --device ${vetId}). ${ver}. Medians.`,
  '',
  '| Operation | Maestro / standard | agemu |',
  '| --- | --- | --- |',
  ...rows.map((r) => `| ${r.join(' | ')} |`),
  '',
  `**Whole flows** (\`vet device ${platform} --driver …\`, ${ROUNDS} round(s), alternating):`,
  '',
  '| Flow | maestro | agemu |',
  '| --- | --- | --- |',
  ...flowRows,
  `| **whole run, end to end** | **${fmt(totals('maestro'))}** | **${fmt(totals('agemu'))}** |`,
  '',
].join('\n');
mkdirSync(cfg.stateDir, { recursive: true });
writeFileSync(join(cfg.stateDir, 'device-bench.md'), md);
writeFileSync(join(cfg.stateDir, 'device-bench.json'), JSON.stringify({ platform, host, agemuId, vetId, rows, runs }, null, 2));
console.log(`\n${md}\nWrote ${join(cfg.stateDir, 'device-bench.md')} and device-bench.json.`);
