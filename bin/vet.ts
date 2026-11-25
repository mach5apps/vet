#!/usr/bin/env bun
// vet: fast, scoped verification for Expo apps. `vet help` lists the verbs.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { close, open, run } from '../src/browser';
import { loadConfig, type Loaded } from '../src/config';
import { defaultBase } from '../src/git';
import { flowFiles, planFromGit, testFiles, type Plan } from '../src/plan';
import { command, line, report, runAll, type Job, type Result } from '../src/run';
import { flowJob, screenJob } from '../src/screens';
import { ensureServer, stopServer } from '../src/server';
import { parseFlow, parseStep, toMaestro } from '../src/steps';
import { checkScreen } from '../src/checks';
import { describeConflicts, findConflicts } from '../src/conflicts';

const HELP = `vet: check what a change touches, prove it on the real UI, gate before merge.

  vet affected [--base <ref>]   lint, types, and the tests, screens and flows the change reaches
  vet plan [--base <ref>]       say what 'affected' would run, and why, without running it
  vet screen <name>... | --all  open screens, screenshot them, check layout and accessibility
  vet drive "<step>"...         drive the app step by step (see steps below), then check the screen
  vet flows [<name>...]         run user flows (flows/*.flow) on the web
  vet flows --maestro <dir>     write the flows as Maestro YAML for iOS and Android
  vet test [<file>...]          the unit and property tests (all, or the files given)
  vet proof [--base <ref>]      affected, then a proof note with screenshots for the PR
  vet gate                      everything: lint, types, every test, screen and flow
  vet server [start|stop]       the warm web dev server vet reuses between runs
  vet note "<what happened>"    log tooling friction to .vet/notes.md

Options: --json (machine output), --app <dir>, --base <ref> (default origin/main), -j <n>.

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
    maestro: { type: 'string' },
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

function typecheckJob(cfg: Loaded): Job[] {
  return cfg.typecheck ? [command('typecheck', cfg.appDir, cfg.typecheck)] : [];
}
function lintJob(cfg: Loaded, files?: string[]): Job[] {
  if (!cfg.lint) return [];
  if (!files) return [command('lint', cfg.appDir, [...cfg.lint.command, ...(cfg.lint.all ?? ['.'])])];
  const src = files.filter((f) => f.startsWith(`${cfg.appDir}/`) && /\.(tsx?|jsx?|json)$/.test(f) && existsSync(f)).map((f) => relative(cfg.appDir, f));
  return src.length === 0 ? [] : [command(`lint (${src.length} files)`, cfg.appDir, [...cfg.lint.command, ...src])];
}
function testJob(cfg: Loaded, files: string[]): Job[] {
  if (!cfg.tests || files.length === 0) return [];
  return [command(`tests (${files.length} files)`, cfg.appDir, [...cfg.tests.command, ...files.map((f) => (f.startsWith('/') ? f : `./${f}`))])];
}

async function browserJobs(cfg: Loaded, screens: string[], flows: string[], fresh = false): Promise<Job[]> {
  if (screens.length + flows.length === 0) return [];
  const { url, warm } = await ensureServer(cfg, say, { fresh });
  if (!warm) say('web server up');
  const all = flowFiles(cfg);
  return [
    ...screens.map((n) => {
      if (!cfg.screens[n]) throw new Error(`No screen "${n}". Screens: ${Object.keys(cfg.screens).join(', ')}`);
      return screenJob(cfg, url, n, cfg.screens[n]);
    }),
    ...flows.map((n) => {
      if (!all[n]) throw new Error(`No flow "${n}". Flows: ${Object.keys(all).join(', ')}`);
      return flowJob(cfg, url, n, all[n]);
    }),
  ];
}

/**
 * Commands first (they need no server), browser jobs beside them. A browser job that fails gets one
 * more run alone (see runAll): load on a small machine shouldn't fail a gate, but a flake is shown.
 */
async function execute(cfg: Loaded, commands: Job[], browser: () => Promise<Job[]>): Promise<Result[]> {
  const onDone = (r: Result) => say(line(r));
  const cmd = runAll(cfg, commands, { limit: commands.length || 1, onDone });
  const web = browser().then((b) => runAll(cfg, b, { limit, retry: true, onDone }));
  const results = [...(await cmd), ...(await web)];
  await close();
  return results;
}

function describe(cfg: Loaded, plan: Plan) {
  const rel = (f: string) => relative(cfg.appDir, f);
  say(`${plan.changed.length} changed file(s) since ${opts.base ?? defaultBase(cfg.repoDir)}${plan.everything ? ': a global file changed, so everything runs' : ''}`);
  for (const [k, v] of Object.entries(plan.reasons)) say(`  · ${k}: ${v}`);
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

async function affected(cfg: Loaded) {
  const plan = planFromGit(cfg, opts.base ?? defaultBase(cfg.repoDir));
  const info = describe(cfg, plan);
  const results = await execute(cfg, [...(plan.typecheck ? typecheckJob(cfg) : []), ...lintJob(cfg, plan.changed), ...testJob(cfg, plan.tests)], () => browserJobs(cfg, plan.screens, plan.flows));
  return { results, info };
}

async function main(): Promise<number> {
  if (opts.help || verb === 'help') {
    console.log(HELP);
    return 0;
  }
  const cfg = await loadConfig(process.cwd(), opts.app);
  switch (verb) {
    case 'plan': {
      const plan = planFromGit(cfg, opts.base ?? defaultBase(cfg.repoDir));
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
      return report(cfg, 'screen', await execute(cfg, [], () => browserJobs(cfg, names, [])), started, !!opts.json);
    }
    case 'flows': {
      const all = flowFiles(cfg);
      const names = args.length ? args : Object.keys(all);
      if (opts.maestro) {
        mkdirSync(opts.maestro, { recursive: true });
        const appJson = await Bun.file(join(cfg.appDir, 'app.json')).json().catch(() => ({}));
        const appId = appJson?.expo?.ios?.bundleIdentifier ?? appJson?.expo?.android?.package ?? 'app';
        const scheme = appJson?.expo?.scheme ?? 'app';
        for (const n of names) writeFileSync(join(opts.maestro, `${n}.yaml`), toMaestro(appId, scheme, parseFlow(all[n]).lines));
        say(`wrote ${names.length} Maestro flow(s) to ${opts.maestro}; run them with: maestro test ${opts.maestro}`);
        return 0;
      }
      return report(cfg, 'flows', await execute(cfg, [], () => browserJobs(cfg, [], names)), started, !!opts.json);
    }
    case 'drive': {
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
      const findings = await checkScreen(s.page, s.errors);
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
        browserJobs(cfg, Object.keys(cfg.screens), Object.keys(flowFiles(cfg)), true));
      return report(cfg, 'gate', results, started, !!opts.json);
    }
    case 'proof': {
      const stop = conflicts(cfg, 'proof');
      if (stop !== undefined) return stop;
      const { results, info } = await affected(cfg);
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
        '| Check | Result | Time | Why it ran |',
        '| --- | --- | --- | --- |',
        ...results.map((r) => `| ${r.name} | ${r.ok ? (r.flaky ? `pass (**flaky**: ${r.flaky.replace(/\|/g, '/')})` : 'pass') : `**fail** (${r.failing})`} | ${(r.ms / 1000).toFixed(1)} s | ${info.reasons[r.name] ?? (r.name === 'typecheck' ? 'source changed' : '')} |`),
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
        say(stopServer(cfg) ? 'stopped' : 'no server vet started is running');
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
