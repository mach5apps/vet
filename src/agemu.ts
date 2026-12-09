// The agemu driver for `vet device` (`native.driver: 'agemu'`, or `--driver agemu`): vet runs each
// flow's steps itself through agentic-emulator (https://github.com/piotr-graczyk-dev/agentic-emulator)
// instead of writing Maestro YAML. agemu answers a screen read in milliseconds where Maestro takes
// hundreds, and needs no JVM. It drives only simulators and emulators it created (named `agemu-*`),
// not real phones: `agemu create --platform android --name pixel`, then `agemu boot agemu-pixel`.
//
// Everything around the flows is vet's as with Maestro: the device found, the fingerprint checked,
// `before` run, the status bar steadied, Metro warmed, ports reversed, the app closed after. Only
// running the steps differs. Hand-written Maestro flows (`native.maestro`) don't run under agemu.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { devClientLink, type Platform, vetLink } from './maestro';
import type { Result } from './run';
import { parseFlow, parseStep, type Step, type Target } from './steps';

export interface Element {
  id?: string;
  text?: string;
  label?: string;
  value?: string;
  role?: string;
  enabled?: boolean;
  checked?: boolean;
  frame: { x: number; y: number; w: number; h: number };
  children?: Element[];
}
export interface Tree {
  width: number;
  height: number;
  root?: Element;
}

/** One agemu call: its JSON answer, or the error it printed. */
export type Call = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; out: string }>;

export function findAgemu(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(':')) if (dir && existsSync(join(dir, 'agemu'))) return join(dir, 'agemu');
  const local = join(process.env.HOME ?? '', '.local', 'bin', 'agemu');
  return existsSync(local) ? local : undefined;
}

/** Runs `agemu <cmd> -d <device> ...` (the device flag goes after the command, as agemu parses it). */
export function caller(bin: string, device: string): Call {
  return async ([cmd, ...rest], timeoutMs = 30_000) => {
    const p = Bun.spawn([bin, cmd, '-d', device, ...rest], { stdout: 'pipe', stderr: 'pipe' });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    clearTimeout(timer);
    return { ok: code === 0, out: code === 0 ? out : (err || out).trim() };
  };
}

interface AgemuDevice {
  id: string;
  name: string;
  platform: string;
  state: string;
}

/**
 * The agemu device for the one vet picked: on iOS the same UDID (`ios:<udid>`); on Android the
 * agemu device whose AVD the emulator at `serial` runs (`adb emu avd name`).
 */
export function agemuDevice(bin: string, platform: Platform, device: string, avdOf: (serial: string) => string | undefined): string {
  const r = spawnSync(bin, ['devices', '--json'], { encoding: 'utf8', timeout: 30_000 });
  const list = (JSON.parse(r.stdout || '[]') as AgemuDevice[]).filter((d) => d.platform === platform && d.state === 'booted');
  const want = platform === 'ios' ? `ios:${device}` : `android:${avdOf(device) ?? ''}`;
  const hit = list.find((d) => d.id === want);
  if (hit) return hit.id;
  const names = list.map((d) => d.name).join(', ') || 'none';
  throw new Error(
    `agemu drives only the devices it made (agemu-*), and ${device} is not one. Booted agemu ${platform} devices: ${names}. ` +
      `Make and boot one (agemu create --platform ${platform} --name ${platform === 'ios' ? 'iphone' : 'pixel'}; agemu boot agemu-…), ` +
      'install the dev build on it (vet device build), then run with --device <its serial or UDID>.',
  );
}

const walk = (e: Element | undefined, fn: (e: Element) => void) => {
  if (!e) return;
  fn(e);
  for (const c of e.children ?? []) walk(c, fn);
};
const textOf = (e: Element) => [e.text, e.label, e.value].filter(Boolean).join('\n');
const within = (e: Element, text: string): boolean => textOf(e).includes(text) || (e.children ?? []).some((c) => within(c, text));
const onScreen = (e: Element, t: Tree) => e.frame.w > 0 && e.frame.h > 0 && e.frame.y + e.frame.h > 0 && e.frame.y < t.height && e.frame.x < t.width;

/** The elements a target names that are on screen: by test id, or holding the text (as Maestro's `text:` matches). */
export function matches(t: Tree, target: Target): Element[] {
  const out: Element[] = [];
  walk(t.root, (e) => {
    if (!onScreen(e, t)) return;
    if ('id' in target ? e.id === target.id : textOf(e).includes(target.text)) out.push(e);
  });
  // By text, the innermost holders: a row's container holds its label's text too.
  return 'id' in target ? out : out.filter((e) => !out.some((o) => o !== e && contains(e, o)));
}
const contains = (outer: Element, inner: Element): boolean => (outer.children ?? []).some((c) => c === inner || contains(c, inner));

const say = (t: Target) => ('id' in t ? t.id : `"${t.text}"`);

export interface Run {
  call: Call;
  platform: Platform;
  appId: string;
  scheme: string;
  slug: string;
  devServer?: string;
  ready?: string;
  /** vet's answer server, for `expect`. */
  vetUrl: string;
  /** Runs after the app's data is cleared and before it starts: gives back what clearing revoked (see grantLocalNetwork). */
  afterClear?: () => void | Promise<void>;
  /** Whether the last link opened on iOS raised the "Open in “App”?" alert: then the next one is waited for. */
  prompted?: boolean;
  outDir: string;
  baselines: { dir: string; record: boolean };
  /** Waits for a condition: tests make it instant. */
  timeoutMs?: number;
  pollMs?: number;
}

export class StepError extends Error {}

/** Polls the screen until `test` holds for it (returning what it found), or fails saying `what`. */
async function until<T>(r: Run, what: string, test: (t: Tree) => T | undefined, timeoutMs = r.timeoutMs ?? 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    const res = await r.call(['ui', '--json']);
    if (res.ok) {
      const t = JSON.parse(res.out) as Tree;
      const v = test(t);
      if (v !== undefined) return v;
    } else last = res.out.split('\n')[0];
    if (Date.now() > end) throw new StepError(`${what}${last ? ` (agemu: ${last})` : ''}`);
    await Bun.sleep(r.pollMs ?? 100);
  }
}

async function must(r: Run, args: string[], what: string, timeoutMs?: number) {
  const res = await r.call(args, timeoutMs);
  if (!res.ok) throw new StepError(`${what}: ${res.out.split('\n')[0]}`);
  return res.out;
}

/**
 * Scrolls until the target is on screen, as vet's Maestro flows do before a tap: a swipe up the
 * middle of the screen, up to 10 times. Returns the element.
 */
async function reach(r: Run, target: Target): Promise<Element> {
  for (let i = 0; ; i++) {
    const res = await r.call(['ui', '--json']);
    const t = res.ok ? (JSON.parse(res.out) as Tree) : undefined;
    const hit = t && matches(t, target)[0];
    if (hit) return hit;
    if (i === 0) {
      // Not there yet may mean not drawn yet: give it the usual wait before scrolling.
      try {
        return await until(r, '', (tt) => matches(tt, target)[0], Math.min(r.timeoutMs ?? 10_000, 3000));
      } catch {}
    }
    if (i >= 10 || !t) throw new StepError(`no ${say(target)} on screen, after scrolling`);
    const x = Math.round(t.width / 2);
    await must(r, ['swipe', String(x), String(Math.round(t.height * 0.7)), String(x), String(Math.round(t.height * 0.3)), '--ms', '250'], 'scroll');
  }
}

/** Before a check: scrolled to the target if it's further down; the check itself says what's wrong. */
const near = (r: Run, target: Target) => reach(r, target).catch(() => {});

/** iOS's alert over a custom-scheme link: its Open button, when it's on screen. */
export function openAlertButton(t: Tree): Element | undefined {
  let titled = false;
  let open: Element | undefined;
  walk(t.root, (e) => {
    if (/^Open in /.test(textOf(e))) titled = true;
    if (e.label === 'Open') open ??= e;
  });
  return titled ? open : undefined;
}

/**
 * Opens a link. An iOS 26 simulator asks "Open in “App”?" over the app on every custom-scheme link
 * and doesn't keep the answer (see openLink in maestro.ts), so on iOS this taps Open when the
 * alert shows. It waits up to 3 s for the alert while links have been raising it, and otherwise
 * looks once, so a simulator that remembers the answer pays one screen read.
 */
async function openUrl(r: Run, url: string, what: string) {
  await must(r, ['open', url], what);
  if (r.platform !== 'ios') return;
  const end = Date.now() + (r.prompted === false ? 0 : 3000);
  for (;;) {
    const res = await r.call(['ui', '--json']);
    const b = res.ok ? openAlertButton(JSON.parse(res.out) as Tree) : undefined;
    if (b) {
      await must(r, ['tap', String(Math.round(b.frame.x + b.frame.w / 2)), String(Math.round(b.frame.y + b.frame.h / 2))], `accept "Open in" for ${what}`);
      r.prompted = true;
      return;
    }
    if (Date.now() >= end) {
      r.prompted = false;
      return;
    }
    await Bun.sleep(r.pollMs ?? 100);
  }
}

async function start(r: Run, clean: boolean) {
  if (clean) {
    await r.call(['terminate', r.appId]);
    await must(r, ['clear-data', r.appId], 'clear the app');
    await r.afterClear?.();
  } else await r.call(['terminate', r.appId]);
  const wait = r.ready ? ['--wait-id', r.ready, '--wait-timeout-ms', '60000'] : [];
  // A dev build starts from its dev-client link (clearing data also wipes its remembered server).
  const launch = r.devServer ? ['open', devClientLink(r.slug, r.devServer), ...wait] : ['launch', r.appId, ...wait];
  let last = '';
  for (let i = 0; i < 3; i++) {
    if (r.devServer && r.platform === 'ios') {
      // The link raises iOS's "Open in" alert, which a wait inside `agemu open` can't get past.
      try {
        await openUrl(r, devClientLink(r.slug, r.devServer), 'the dev-client link');
        if (r.ready) await until(r, `no ${r.ready} after 60 s`, (t) => matches(t, { id: r.ready! })[0], 60_000);
        return;
      } catch (e) {
        last = (e as Error).message;
      }
    } else {
      const res = await r.call(launch, 90_000);
      if (res.ok) return;
      last = res.out.split('\n')[0];
    }
    await r.call(['terminate', r.appId]);
  }
  throw new StepError(`the app did not start${r.ready ? ` (no ${r.ready})` : ''}: ${last}`);
}

/** A swipe's start and end, as fractions of the element's frame: across its middle, 80% to 20%. */
const SWIPES = { left: [0.8, 0.5, 0.2, 0.5], right: [0.2, 0.5, 0.8, 0.5], up: [0.5, 0.8, 0.5, 0.2], down: [0.5, 0.2, 0.5, 0.8] } as const;

/** One step, as vet's Maestro flows do it. */
export async function step(r: Run, s: Step, first: boolean, expectId: () => string) {
  switch (s.kind) {
    case 'open': {
      const path = s.route.replace(/^\//, '');
      if (path !== '' || !first) await openUrl(r, `${r.scheme}://${path}`, `open ${s.route}`);
      return;
    }
    case 'tap': {
      await reach(r, s.target);
      await must(r, ['tap', ...('id' in s.target ? ['--id', s.target.id] : ['--contains', s.target.text])], `tap ${say(s.target)}`);
      return;
    }
    case 'swipe': {
      const e = await reach(r, s.target);
      const { x, y, w, h } = e.frame;
      const [fx, fy, tx, ty] = SWIPES[s.dir];
      const at = (n: number) => String(Math.round(n));
      await must(r, ['swipe', at(x + w * fx), at(y + h * fy), at(x + w * tx), at(y + h * ty), '--ms', '300'], `swipe ${say(s.target)} ${s.dir}`);
      return;
    }
    case 'see':
      await near(r, s.target);
      await until(r, `no ${say(s.target)}${s.text ? ` holding "${s.text}"` : ''} on screen`, (t) => matches(t, s.target).find((e) => s.text === undefined || within(e, s.text)));
      return;
    case 'label':
      await near(r, s.target);
      await until(r, `no ${say(s.target)} labelled "${s.text}"`, (t) => matches(t, s.target).find((e) => (e.label ?? '').includes(s.text)));
      return;
    case 'gone':
      await until(r, `${say(s.target)} is still on screen`, (t) => (matches(t, s.target).length === 0 ? true : undefined));
      return;
    case 'enabled':
    case 'disabled':
      await near(r, s.target);
      await until(r, `${say(s.target)} is not ${s.kind}`, (t) => matches(t, s.target).find((e) => (e.enabled !== false) === (s.kind === 'enabled')));
      return;
    case 'checked':
    case 'unchecked':
      await near(r, s.target);
      await until(r, `${say(s.target)} is not ${s.kind}`, (t) => matches(t, s.target).find((e) => !!e.checked === (s.kind === 'checked')));
      return;
    case 'type': {
      const e = await reach(r, s.target);
      await must(r, ['tap', ...('id' in s.target ? ['--id', s.target.id] : ['--contains', s.target.text])], `tap ${say(s.target)}`);
      // Maestro's eraseText: delete what the field holds, then type.
      const held = (e.value ?? e.text ?? '').length;
      for (let i = 0; i < held; i++) await must(r, ['key', 'delete'], 'erase');
      await must(r, ['type', s.text], `type into ${say(s.target)}`);
      return;
    }
    case 'wait':
      await Bun.sleep(s.ms);
      return;
    case 'reload':
      await start(r, false);
      return;
    case 'hide':
      await must(r, ['key', 'home'], 'go home');
      return;
    case 'show':
      await must(r, ['launch', r.appId], 'come back to the app');
      return;
    case 'clock':
      await openUrl(r, vetLink(r.scheme, 'clock', { advance: s.ms }), 'clock');
      return;
    case 'clockAt':
      await openUrl(r, vetLink(r.scheme, 'clock', { at: s.at }), 'clock at');
      return;
    case 'state':
      await openUrl(r, vetLink(r.scheme, 'state', { patch: JSON.stringify(s.patch) }), 'state');
      return;
    case 'expect': {
      const id = expectId();
      await openUrl(r, vetLink(r.scheme, 'expect', { id, path: s.path, op: s.op, value: JSON.stringify(s.value), to: r.vetUrl }), 'expect');
      const a = (await (await fetch(`${r.vetUrl}/expect/${encodeURIComponent(id)}`)).json()) as { ok: boolean; message?: string };
      if (!a.ok) throw new StepError(a.message ?? `expect ${s.path} ${s.op} ${JSON.stringify(s.value)} failed`);
      return;
    }
    case 'shot': {
      const file = join(r.outDir, `${s.name}.png`);
      await must(r, ['screenshot', '-o', file], `shot ${s.name}`);
      if (r.baselines.record) {
        const dir = join(r.baselines.dir, r.platform);
        mkdirSync(dir, { recursive: true });
        copyFileSync(file, join(dir, `${s.name}.png`));
      }
      return;
    }
  }
}

/** Runs each flow from a clean start, one after another, and reports one result per flow. */
export async function runFlowsWithAgemu(r: Run, flows: Record<string, string>, log: (s: string) => void): Promise<Result[]> {
  mkdirSync(r.outDir, { recursive: true });
  const results: Result[] = [];
  for (const [name, text] of Object.entries(flows)) {
    const t0 = Date.now();
    const lines = parseFlow(text).lines;
    let n = 0;
    let failed: string | undefined;
    try {
      await start(r, true);
      for (const [i, line] of lines.entries()) {
        try {
          await step(r, parseStep(line), i === 0, () => `${name}.${++n}`);
        } catch (e) {
          failed = `${line}: ${(e as Error).message}`;
          break;
        }
      }
    } catch (e) {
      failed = `launch: ${(e as Error).message}`;
    }
    if (failed) await r.call(['screenshot', '-o', join(r.outDir, `${name}-failed.png`)]);
    const res: Result = {
      name: `device ${r.platform} ${name}`,
      ok: !failed,
      ms: Date.now() - t0,
      findings: [],
      failing: failed ? 1 : 0,
      output: failed ? `${failed}\n    The screen when it failed: ${join(r.outDir, `${name}-failed.png`)}` : undefined,
    };
    log(`${res.ok ? '✓' : '✗'} ${res.name} (${(res.ms / 1000).toFixed(1)}s)`);
    results.push(res);
  }
  return results;
}
