#!/usr/bin/env bun
// vet: fast, scoped verification for Expo apps. `vet help` lists the verbs.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { close, open, run } from '../src/browser';
import { buildWeb, serveBuilt, type Served } from '../src/built';
import { loadConfig, shipsWeb, type Loaded } from '../src/config';
import { init } from '../src/init';
import { defaultBase } from '../src/git';
import { flowFiles, planFromGit, testFiles, type Plan } from '../src/plan';
import { Cache, type Trust } from '../src/cache';
import { command, jobs, line, modulesOf, report, runAll, type Job, type Result } from '../src/run';
import { flowJob, screenJob } from '../src/screens';
import { ensureServer, stop, stopServer } from '../src/server';
import { parseFlow, parseStep } from '../src/steps';
import { maestroFiles } from '../src/maestro';
import { deviceRun, DeviceSetupError, nativeApp, releaseDevices, target } from '../src/device';
import { build, recordFingerprint } from '../src/fingerprint';
import { checkScreen } from '../src/checks';
import { describeConflicts, findConflicts } from '../src/conflicts';

const HELP = `vet: check what a change touches, prove it on the real UI, gate before merge.

  vet init [--web | --no-web] [--no-preview]
                                set the app up for vet, and say where it ships: iOS and Android
                                (--no-web, the default) or the web too (--web). --no-preview runs
                                no browser: screens and flows only on a device
  vet affected [--base <ref>]   lint, types, and the tests, screens and flows the change reaches
  vet plan [--base <ref>]       say what 'affected' would run, and why, without running it
  vet screen <name>... | --all  open screens, screenshot them, check layout and accessibility
  vet drive "<step>"...         drive the app step by step (see steps below), then check the screen
  vet flows [<name>...]         run user flows (flows/*.flow) on the web
  vet flows --maestro <dir>     write the flows as Maestro YAML for iOS and Android
  vet device ios|android [<flow>...] [--record] [--release] [--device <id>] [--no-boot] [--driver maestro|agemu]
                                run the flows on a simulator or emulator with Maestro
  vet device build ios|android  build and install the dev build, and record its native fingerprint
  vet device record ios|android record the fingerprint of a dev build made from this tree some other way
  vet test [<file>...]          the unit and property tests (all, or the files given)
  vet proof [--base <ref>]      affected, then a proof note with screenshots for the PR
  vet gate                      everything: lint, types, every test, screen and flow
  vet server [start|stop]       the warm web dev server vet reuses between runs
  vet note "<what happened>"    log tooling friction to .vet/notes.md

Options: --dry-run (init: say what would change), --json (machine output), --app <dir>, --base <ref> (default origin/main), -j <n>,
         --built (affected, screen, flows: check the prebuilt web bundle, as gate and proof do),
         --no-cache (run every check, even one whose inputs match an earlier pass).
device:  --record (write screenshot baselines), --release (a release build: no dev server),
         --device <id> (an adb serial or simulator UDID, when more than one is up),
         --no-boot (Android: don't boot an AVD when no device is up),
         --driver maestro|agemu (what runs the steps; agemu: agentic-emulator, on agemu-* devices only).

Steps: open <route> · tap <id|"text"> · see <id|"text"> ["text"] · gone <id> · type <id> <text>
       label <id> "text" · enabled|disabled <id> · checked|unchecked <id>
       clock +25m · clock at <ISO time> · hide · show · wait <ms> · reload · state {json} · shot <name>
       expect <path> ==|!=|>|>=|<|<= <json>   (the app's state, e.g. expect game.lumens == 6)
`;

const { values: opts, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    json: { type: 'boolean' },
    app: { type: 'string' },
    base: { type: 'string' },
    all: { type: 'boolean' },
    built: { type: 'boolean' },
    driver: { type: 'string' },
    maestro: { type: 'string' },
    record: { type: 'boolean' },
    release: { type: 'boolean' },
    device: { type: 'string' },
    'no-boot': { type: 'boolean' },
    web: { type: 'boolean' },
    'no-web': { type: 'boolean' },
    preview: { type: 'boolean' },
    'no-preview': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'no-cache': { type: 'boolean' },
    j: { type: 'string', short: 'j' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [verb = 'help', ...args] = positionals;
const started = Date.now();
const say = (s: string) => {
  if (!opts.json) console.log(s);
};
const limit = opts.j ? Number(opts.j) : undefined;

// Each check carries its cache key (cache.ts): the content hash of everything it reads.
let cache: Cache | undefined;
const keys = new Map<string, string>();
const cacheOf = (cfg: Loaded) => (cache ??= new Cache(cfg, !opts['no-cache']));
/** TypeScript, JavaScript and JSON: what a type checker or linter reads (bun.lock pins node_modules). */
const CODE = /\.(c|m)?(t|j)sx?$|\.json$|\.jsonc$|(^|\/)bun\.lock$/;

function keyed(cfg: Loaded, job: Job, key: string): Job {
  keys.set(job.name, key);
  return { ...job, est: cacheOf(cfg).time(job.name) };
}
function typecheckJob(cfg: Loaded): Job[] {
  return cfg.typecheck ? [keyed(cfg, command('typecheck', cfg.appDir, cfg.typecheck), cacheOf(cfg).commandKey(cfg.typecheck, CODE))] : [];
}
function lintJob(cfg: Loaded, files?: string[]): Job[] {
  if (!cfg.lint) return [];
  const job = (name: string, argv: string[]) => keyed(cfg, command(name, cfg.appDir, argv), cacheOf(cfg).commandKey(argv, CODE));
  if (!files) return [job('lint', [...cfg.lint.command, ...(cfg.lint.all ?? ['.'])])];
  const src = files.filter((f) => f.startsWith(`${cfg.appDir}/`) && /\.(tsx?|jsx?|json)$/.test(f) && existsSync(f)).map((f) => relative(cfg.appDir, f));
  return src.length === 0 ? [] : [job(`lint (${src.length} files)`, [...cfg.lint.command, ...src])];
}
function testJob(cfg: Loaded, files: string[]): Job[] {
  if (!cfg.tests || files.length === 0) return [];
  // Tests can read any file, so they're keyed on every file git sees in the app.
  const argv = [...cfg.tests.command, ...files.map((f) => (f.startsWith('/') ? relative(cfg.appDir, f).replace(/^(?!\.)/, './') : `./${f}`))];
  return [keyed(cfg, command(`tests (${files.length} files)`, cfg.appDir, argv), cacheOf(cfg).commandKey(argv))];
}

/** How browser jobs reach the app: the warm dev server, a fresh one (gate without a build), or the prebuilt bundle. */
type Serve = 'warm' | 'fresh' | 'built';
/** Results that came before the browser jobs (the web build), and the built bundle's server. */
let before: Result[] = [];
let served: Served | undefined;
/** How the server the browser jobs used came up: fresh for this run (a new build counts), or warm from an earlier one. */
let trust: Trust = 'warm';
/** Whether the browser jobs check the prebuilt bundle, which takes more jobs at once (run.ts jobs). */
let builtRun = false;

/** The app's address for `serve`; undefined when the web build failed (its result says why). */
async function appUrl(cfg: Loaded, serve: Serve): Promise<string | undefined> {
  if (serve === 'built') {
    const b = await buildWeb(cfg, opts['no-cache'] ? undefined : cacheOf(cfg).commandKey([...cfg.web!.build!.command, JSON.stringify(cfg.web!.build!.env ?? {}), JSON.stringify(cfg.web!.env ?? {})]));
    before.push(b);
    say(line(b));
    if (!b.ok) return undefined;
    served = serveBuilt(join(cfg.appDir, cfg.web!.build!.dir));
    trust = 'fresh';
    return served.url;
  }
  const { url, warm } = await ensureServer(cfg, say, { fresh: serve === 'fresh' });
  if (!warm) say('web server up');
  trust = warm ? 'warm' : 'fresh';
  return url;
}

/** `built` when the config has a web build and the verb (or --built) asks for it. */
const serveFor = (cfg: Loaded, wantBuilt: boolean, otherwise: Serve): Serve => {
  if ((wantBuilt || opts.built) && cfg.web?.build) return 'built';
  if (opts.built) throw new Error('--built needs web.build in the config');
  return otherwise;
};

/** Thrown by a job whose built bundle never came: it is reported as not run, not as failing. */
class NoBuild extends Error {}

async function browserJobs(cfg: Loaded, screens: string[], flows: string[], serve: Serve = 'warm'): Promise<Job[]> {
  if (screens.length + flows.length === 0) return [];
  if (!cfg.preview) {
    // No browser for this app: say what didn't run here, and where it does.
    const what = [screens.length && `${screens.length} screen(s)`, flows.length && `${flows.length} flow(s)`].filter(Boolean).join(' and ');
    return [{ name: 'screens and flows', run: async () => ({ ok: true, findings: [], skipped: `${what}: no web preview (preview: false); run them with vet device ios|android` }) }];
  }
  const all = flowFiles(cfg);
  for (const n of screens) if (!cfg.screens[n]) throw new Error(`No screen "${n}". Screens: ${Object.keys(cfg.screens).join(', ')}`);
  for (const n of flows) if (!all[n]) throw new Error(`No flow "${n}". Flows: ${Object.keys(all).join(', ')}`);
  // The server (or the build) starts when the first job that isn't cached asks for it: a run that's
  // all cached needs neither.
  let up: Promise<string | undefined> | undefined;
  const url = async () => {
    up ??= appUrl(cfg, serve);
    const u = await up;
    if (!u) throw new NoBuild('the web build failed (see "web build"), so this did not run');
    return u;
  };
  // A pass on the built bundle and one on the dev server are different passes.
  const kind = serve === 'built' ? `built:${JSON.stringify(cfg.web?.build)}` : 'dev';
  builtRun = serve === 'built';
  const c = cacheOf(cfg);
  const guard = (job: Job): Job => ({
    ...job,
    run: () => job.run().catch((e) => {
      if (e instanceof NoBuild) return { ok: true, findings: [], skipped: e.message };
      throw e;
    }),
  });
  return [
    ...screens.map((n) => keyed(cfg, guard(screenJob(cfg, url, n, cfg.screens[n])), c.browserKey({ screen: n, ...cfg.screens[n] }, kind))),
    ...flows.map((n) => keyed(cfg, guard(flowJob(cfg, url, n, all[n])), c.browserKey({ flow: n, text: all[n] }, kind))),
  ];
}

/** A job whose key matches an earlier pass returns that pass (and its screenshots) instead of running. */
function fromCache(cfg: Loaded, list: Job[], fresh: boolean): Job[] {
  const c = cacheOf(cfg);
  return list.map((job) => {
    const key = keys.get(job.name);
    const hit = key ? c.get(job.name, key, { fresh }) : undefined;
    if (!hit) return job;
    return { name: job.name, est: 0, run: async () => ({ ok: true, findings: hit.result.findings, output: hit.result.output, shots: c.restoreShots(hit), cached: { at: hit.at, ms: hit.ms } }) };
  });
}

/** Keeps each clean pass that ran (not cached, not flaky) for the next run, and every job's time. */
function remember(cfg: Loaded, results: Result[], browser: Set<string>) {
  const c = cacheOf(cfg);
  // The files as they are now, after the checks ran: one edited meanwhile keeps its checks out.
  c.refresh();
  for (const r of results) {
    if (r.cached) continue;
    c.noteTime(r.name, r.ms);
    const key = keys.get(r.name);
    if (!key) continue;
    if (browser.has(r.name)) c.put(r.name, key, r, { trust, modules: modulesOf.get(r) ?? undefined });
    else c.put(r.name, key, r);
  }
  c.save();
}

/**
 * Commands first (they need no server), browser jobs beside them. A browser job that fails gets one
 * more run alone (see runAll): load on a small machine shouldn't fail a gate, but a flake is shown.
 * `fresh` (gate): only cached passes seen on a fresh server count.
 */
async function execute(cfg: Loaded, commands: Job[], browser: () => Promise<Job[]>, fresh = false): Promise<Result[]> {
  const onDone = (r: Result) => say(line(r));
  const cmds = fromCache(cfg, commands, fresh);
  const cmd = runAll(cfg, cmds, { limit: cmds.length || 1, onDone });
  const names = new Set<string>();
  const web = browser().then((b) => {
    for (const j of b) names.add(j.name);
    return runAll(cfg, fromCache(cfg, b, fresh), { limit: limit ?? jobs(builtRun), retry: true, onDone });
  });
  try {
    const [c, w] = [await cmd, await web];
    const results = [...c, ...before, ...w];
    remember(cfg, results, names);
    return results;
  } finally {
    before = [];
    served?.stop();
    served = undefined;
    await close();
  }
}

function describe(cfg: Loaded, plan: Plan) {
  const rel = (f: string) => relative(cfg.appDir, f);
  say(`${plan.changed.length} changed file(s) since ${opts.base ?? defaultBase(cfg.repoDir)}${plan.everything ? ': a global file changed, so everything runs' : ''}`);
  for (const [k, v] of Object.entries(plan.reasons)) say(`  · ${k}: ${v}`);
  for (const u of plan.unsure ?? []) say(`  ? ${u}`);
  if (!plan.typecheck && plan.tests.length + plan.screens.length + plan.flows.length === 0) say('  nothing in the app is affected');
  return { ...plan, changed: plan.changed.map(rel) };
}

/**
 * Fails the run before anything else when the tree holds merge conflicts: an unmerged file, or a
 * line starting with a conflict marker. Returns the exit code, or undefined when the tree is clean.
 */
function conflicts(cfg: Loaded, verb: string): number | undefined {
  const c = findConflicts(cfg.repoDir, cfg.appDir);
  const text = describeConflicts(c);
  if (!text) return undefined;
  return report(cfg, verb, [{ name: 'merge conflicts', ok: false, ms: Date.now() - started, findings: [], failing: 1, output: text }], started, !!opts.json, { conflicts: c });
}

/** The gate checks from cold: incremental type-check state vet keeps in .vet is thrown away first. */
function dropBuildInfo(cfg: Loaded) {
  if (!existsSync(cfg.stateDir)) return;
  for (const f of readdirSync(cfg.stateDir)) if (f.includes('tsbuildinfo')) rmSync(join(cfg.stateDir, f), { recursive: true, force: true });
}

async function affected(cfg: Loaded, built = false) {
  const plan = await planFromGit(cfg, opts.base ?? defaultBase(cfg.repoDir));
  const info = describe(cfg, plan);
  const results = await execute(cfg, [...(plan.typecheck ? typecheckJob(cfg) : []), ...lintJob(cfg, plan.changed), ...testJob(cfg, plan.tests)], () => browserJobs(cfg, plan.screens, plan.flows, serveFor(cfg, built, 'warm')));
  return { results, info };
}

function driverOpt(): 'maestro' | 'agemu' | undefined {
  if (opts.driver === undefined) return undefined;
  if (opts.driver !== 'maestro' && opts.driver !== 'agemu') throw new Error(`--driver takes maestro or agemu, not "${opts.driver}"`);
  return opts.driver;
}

async function main(): Promise<number> {
  if (opts.help || verb === 'help') {
    console.log(HELP);
    return 0;
  }
  if (verb === 'init') {
    const pick = (yes?: boolean, no?: boolean) => (yes ? true : no ? false : undefined);
    if (opts.web && opts['no-web']) throw new Error('Pick one: --web or --no-web.');
    const r = init(join(process.cwd(), opts.app ?? '.'), { web: pick(opts.web, opts['no-web']), preview: pick(opts.preview, opts['no-preview']) }, !!opts['dry-run']);
    if (opts.json) console.log(JSON.stringify(r, null, 2));
    else {
      for (const c of r.changes) console.log(`  ${opts['dry-run'] ? 'would have ' : ''}${c}`);
      if (r.changes.length === 0) console.log('  nothing to change');
      console.log(`\nplatforms: ${r.platforms.join(', ')}${r.preview ? '' : ' (no web preview)'}\n${r.notes.join('\n')}`);
    }
    return 0;
  }
  const cfg = await loadConfig(process.cwd(), opts.app);
  switch (verb) {
    case 'plan': {
      const plan = await planFromGit(cfg, opts.base ?? defaultBase(cfg.repoDir));
      const info = describe(cfg, plan);
      if (opts.json) console.log(JSON.stringify(info, null, 2));
      return 0;
    }
    case 'affected': {
      const stop = conflicts(cfg, 'affected');
      if (stop !== undefined) return stop;
      const { results, info } = await affected(cfg);
      return report(cfg, 'affected', results, started, !!opts.json, { plan: info });
    }
    case 'screen': {
      const names = opts.all ? Object.keys(cfg.screens) : args;
      if (names.length === 0) throw new Error(`Name a screen, or --all. Screens: ${Object.keys(cfg.screens).join(', ')}`);
      return report(cfg, 'screen', await execute(cfg, [], () => browserJobs(cfg, names, [], serveFor(cfg, false, 'warm'))), started, !!opts.json);
    }
    case 'flows': {
      const all = flowFiles(cfg);
      const names = args.length ? args : Object.keys(all);
      if (opts.maestro) {
        // Without a device in mind: release-build launches, unless a native.server says otherwise at run time.
        const app = await nativeApp(cfg, 'ios', true);
        const files = maestroFiles(Object.fromEntries(names.map((n) => [n, parseFlow(all[n]).lines])), { ...app, ready: cfg.native?.ready });
        for (const [f, text] of Object.entries(files)) {
          mkdirSync(join(opts.maestro, f, '..'), { recursive: true });
          writeFileSync(join(opts.maestro, f), text);
        }
        say(`wrote ${names.length} Maestro flow(s) to ${opts.maestro}; to run them on a device, use: vet device ios|android`);
        return 0;
      }
      return report(cfg, 'flows', await execute(cfg, [], () => browserJobs(cfg, [], names, serveFor(cfg, false, 'warm'))), started, !!opts.json);
    }
    case 'device': {
      const sub = args[0] === 'build' || args[0] === 'record' ? args[0] : undefined;
      const platform = sub ? args[1] : args[0];
      if (platform !== 'ios' && platform !== 'android') throw new Error('vet device takes a platform: vet device [build|record] ios|android [<flow>...]');
      try {
        const o = { platform, flows: args.slice(sub ? 2 : 1), record: opts.record, release: opts.release, device: opts.device, noBoot: opts['no-boot'], driver: driverOpt(), log: say, stream: !opts.json } as const;
        if (sub) {
          const t = await target(cfg, { ...o, flows: [] });
          if (sub === 'record') {
            recordFingerprint(cfg, t, say);
            return 0;
          }
          return build(cfg, t, say, !opts.json);
        }
        const results = await deviceRun(cfg, { ...o, flows: [...o.flows] });
        for (const r of results) say(line(r));
        return report(cfg, 'device', results, started, !!opts.json);
      } catch (e) {
        if (e instanceof DeviceSetupError) {
          console.error(`vet device: ${e.message}`);
          return 2;
        }
        throw e;
      }
    }
    case 'drive': {
      if (!cfg.preview) throw new Error('vet drive runs in the web preview, which this app turned off (preview: false). On a device: vet device ios|android <flow>.');
      const { url } = await ensureServer(cfg, say);
      const s = await open(cfg, url);
      const steps = args.map(parseStep);
      if (steps[0]?.kind !== 'open') steps.unshift({ kind: 'open', route: '/' });
      let failed = '';
      for (let i = 0; i < steps.length; i++) {
        const t = Date.now();
        try {
          await run(cfg, s, steps[i]);
          say(`✓ ${args[i - (steps.length - args.length)] ?? 'open /'} (${Date.now() - t} ms)`);
        } catch (e) {
          failed = `${args[i - (steps.length - args.length)] ?? 'open /'}: ${(e as Error).message.split('\n')[0]}`;
          say(`✗ ${failed}`);
          break;
        }
      }
      await run(cfg, s, { kind: 'shot', name: 'drive' });
      const findings = await checkScreen(s.page, s.errors, shipsWeb(cfg));
      const result: Result = {
        name: 'drive', ok: !failed, ms: Date.now() - started, findings,
        failing: findings.filter((f) => f.level === 'error' && !(cfg.allow ?? []).includes(f.rule)).length,
        output: failed || undefined, shots: s.shots,
      };
      result.ok = result.ok && result.failing === 0;
      await close();
      return report(cfg, 'drive', [result], started, !!opts.json);
    }
    case 'test': {
      const files = args.length ? args : testFiles(cfg);
      return report(cfg, 'test', await execute(cfg, testJob(cfg, files), async () => []), started, !!opts.json);
    }
    case 'gate': {
      const stop = conflicts(cfg, 'gate');
      if (stop !== undefined) return stop;
      dropBuildInfo(cfg);
      const results = await execute(cfg, [...typecheckJob(cfg), ...lintJob(cfg), ...testJob(cfg, testFiles(cfg))], () =>
        browserJobs(cfg, Object.keys(cfg.screens), Object.keys(flowFiles(cfg)), serveFor(cfg, true, 'fresh')), true);
      return report(cfg, 'gate', results, started, !!opts.json);
    }
    case 'proof': {
      const stop = conflicts(cfg, 'proof');
      if (stop !== undefined) return stop;
      const { results, info } = await affected(cfg, true);
      const dir = join(cfg.stateDir, 'proof');
      mkdirSync(dir, { recursive: true });
      const shots = results.flatMap((r) => r.shots ?? []);
      for (const s of shots) copyFileSync(s, join(dir, basename(s)));
      const ok = results.every((r) => r.ok);
      const note = [
        `## Proof (vet ${ok ? 'passed' : 'FAILED'})`,
        '',
        `Changed: ${info.changed.length} file(s). Checked what they reach:`,
        '',
        ...(shots.length && !shipsWeb(cfg) ? ["Screens and flows ran in vet's web preview of the phone app (it ships on iOS and Android); native-only UI needs `vet device`.", ''] : []),
        '| Check | Result | Time | Why it ran |',
        '| --- | --- | --- | --- |',
        ...results.map((r) => `| ${r.name} | ${r.cached ? `pass (cached: the same inputs passed ${new Date(r.cached.at).toISOString().slice(0, 16)}Z)` : r.ok ? (r.flaky ? `pass (**flaky**: ${r.flaky.replace(/\|/g, '/')})` : 'pass') : `**fail** (${r.failing})`} | ${((r.cached?.ms ?? r.ms) / 1000).toFixed(1)} s | ${info.reasons[r.name] ?? (r.name === 'typecheck' ? 'source changed' : '')} |`),
        '',
        shots.length ? `Screenshots (look at each before you claim the change works): ${shots.map((s) => basename(s)).join(', ')}` : 'No screens affected.',
        '',
      ].join('\n');
      writeFileSync(join(dir, 'proof.md'), note);
      say(`\n${note}\nwrote ${join(dir, 'proof.md')}`);
      return report(cfg, 'proof', results, started, !!opts.json, { plan: info, proof: join(dir, 'proof.md') });
    }
    case 'server': {
      if (args[0] === 'stop') {
        const web = stopServer(cfg);
        // First the app and its forward on the device: left calling a stopped Metro, it wedges adb.
        await releaseDevices(cfg, say);
        const device = stop(cfg, 'device-server');
        say(web || device ? `stopped ${[web && 'the web server', device && 'the device dev server'].filter(Boolean).join(' and ')}` : 'no server vet started is running');
        return 0;
      }
      const { url, warm } = await ensureServer(cfg, say);
      say(`${warm ? 'already up' : 'up'}: ${url}`);
      return 0;
    }
    case 'note': {
      mkdirSync(cfg.stateDir, { recursive: true });
      appendFileSync(join(cfg.stateDir, 'notes.md'), `- ${new Date().toISOString()} ${args.join(' ')}\n`);
      say('noted');
      return 0;
    }
    default:
      console.error(`Unknown verb "${verb}".\n\n${HELP}`);
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  async (e) => {
    await close().catch(() => {});
    console.error(`vet: ${(e as Error).message}`);
    process.exit(2);
  },
);
