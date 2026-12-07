// Runs a round: an app's scenarios, each with its people, several runs each, a few at a time; then the
// digest (digest.ts) and, with --designer, the ranked fix list (designer.ts).
//
//   bun bench/panel/round.ts --app driftlight --round r3 [--scenario two-days] [--people p2,p3]
//       [--runs 1] [-j 3] [--model sonnet] [--url u] [--quick] [--plan] [--designer --app-dir ../driftlight]
//
// Every person-day is one `claude -p` session, which counts toward a Claude plan's usage limits.
// --plan prints how many sessions a round would start, and starts none. Runs default to 1; --runs 2 or 3
// to confirm a finding. To spend less: --quick (first day only, Haiku), or fewer --people or --scenario.
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { writeDigest } from './digest';
import { readScenario, scenariosFor } from './persona';

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const opt = (name: string, dflt: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const list = (name: string) => (opt(name, '') ? opt(name, '').split(',').map((s) => s.trim()).filter(Boolean) : []);
const quick = has('--quick');
const app = opt('--app', 'any');
const round = opt('--round', new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'));
const runs = Number(opt('--runs', '1'));
const jobs = Number(opt('-j', '3'));
const model = opt('--model', quick ? 'haiku' : 'sonnet');
const here = new URL('.', import.meta.url).pathname;
const people = readdirSync(join(here, 'people')).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort();

const wantScenarios = list('--scenario');
const wantPeople = list('--people');
const scenarios = scenariosFor(join(here, 'scenarios'), app).filter((f) => wantScenarios.length === 0 || wantScenarios.some((w) => f.endsWith(`/${w}.md`)));
if (!scenarios.length) throw new Error(`no scenarios for ${app}${wantScenarios.length ? ` named ${wantScenarios.join(', ')}` : ''} in ${join(here, 'scenarios')}`);

type Job = { scenario: string; person: string; run: number; days: number[] };
const todo: Job[] = [];
for (const file of scenarios) {
  const s = readScenario(file);
  const who = (s.people === 'all' ? people : s.people).filter((p) => wantPeople.length === 0 || wantPeople.some((w) => p.startsWith(w)));
  const days = quick ? s.days.slice(0, 1) : s.days;
  for (const person of who) for (let run = 1; run <= runs; run++) todo.push({ scenario: file, person, run, days });
}
const sessions = todo.reduce((n, j) => n + j.days.length, 0);
console.log(`round ${round} (${app}, ${model}): ${todo.length} runs, ${sessions} claude -p sessions, ${jobs} at a time`);
for (const j of todo) console.log(`  ${j.scenario.split('/').at(-1)?.replace('.md', '')}.${j.person}-${j.run}: day ${j.days.join(',')}`);
if (has('--plan')) process.exit(0);

const pass = ['--url', '--minutes', '--budget'].flatMap((f) => (has(f) ? [f, opt(f, '')] : []));
const runner = join(here, 'run.ts');
async function worker() {
  for (let j = todo.shift(); j; j = todo.shift()) {
    const job = j;
    await new Promise<void>((done) => {
      spawn('bun', [
        runner, join(here, 'people', `${job.person}.md`), '--scenario', job.scenario, '--round', round, '--run', String(job.run),
        '--days', job.days.join(','), '--model', model, ...pass,
      ], { stdio: 'inherit' }).on('exit', () => done());
    });
  }
}
await Promise.all(Array.from({ length: jobs }, worker));

const base = resolve('.vet/panel', round);
console.log(`digest: ${writeDigest(base)}`);
if (has('--designer')) {
  const r = spawnSync('bun', [join(here, 'designer.ts'), '--round', round, ...(has('--app-dir') ? ['--app-dir', opt('--app-dir', '')] : [])], { stdio: 'inherit' });
  if (r.status !== 0) console.error('the designer step failed; run bench/panel/designer.ts again');
}
