// Runs a round: every persona (or the ones named), several runs each, a few at a time, then writes
// .vet/panel/<round>/summary.md from what the runs left: verdicts against app state, how each day
// ended, taps where nothing happened, and the strongest moments with their screenshots.
//
//   bun bench/panel/round.ts --round r2 [--runs 3] [-j 3] [--model sonnet] [--url u] [--days 1,2] [p2-rager p3-anxious]
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const round = opt('--round', new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'));
const runs = Number(opt('--runs', '3'));
const jobs = Number(opt('-j', '3'));
const pass = ['--model', '--url', '--days', '--minutes', '--budget'].flatMap((f) => (args.includes(f) ? [f, opt(f, '')] : []));
const flagged = new Set(['--round', '--runs', '-j', ...pass.filter((_, i) => i % 2 === 0)].flatMap((f) => [args.indexOf(f), args.indexOf(f) + 1]));
const named = args.filter((a, i) => !a.startsWith('-') && !flagged.has(i));
const dir = new URL('./personas/', import.meta.url).pathname;
const personas = readdirSync(dir).filter((f) => f.endsWith('.md') && (named.length === 0 || named.some((n) => f.startsWith(n)))).map((f) => join(dir, f));

const todo = personas.flatMap((p) => Array.from({ length: runs }, (_, i) => [p, i + 1] as const));
const runner = new URL('./run.ts', import.meta.url).pathname;
console.log(`round ${round}: ${personas.length} personas x ${runs} runs, ${jobs} at a time`);
async function worker() {
  for (let next = todo.shift(); next; next = todo.shift()) {
    const [p, n] = next;
    await new Promise<void>((done) => spawn('bun', [runner, p, '--round', round, '--run', String(n), ...pass], { stdio: 'inherit' }).on('exit', () => done()));
  }
}
await Promise.all(Array.from({ length: jobs }, worker));

// The summary: counts and quotes, built by code; a designer agent (or a person) reads this first.
const base = resolve('.vet/panel', round);
const rows: string[] = [];
const moments: { i: number; line: string }[] = [];
const dead: string[] = [];
for (const d of readdirSync(base).sort()) {
  const res = join(base, d, 'result.json');
  if (!existsSync(res)) continue;
  const r = JSON.parse(readFileSync(res, 'utf8'));
  const days = r.days.map((x: any) => `d${x.day} ${x.ended.end}${x.ended.end === 'give_up' ? ` ("${String(x.ended.reason ?? '').slice(0, 60)}")` : ''}, ${x.steps} steps`).join('; ');
  const checks = (r.days.at(-1)?.checks ?? []).map((c: any) => `${c.ok ? 'yes' : 'no'}: ${c.label}`).join('; ');
  rows.push(`| ${d} | ${r.verdict} | ${days} | ${checks || '-'} |`);
  const log = join(base, d, 'steps.jsonl');
  const steps = (existsSync(log) ? readFileSync(log, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const s of steps) {
    if (!s.action) continue;
    if (s.intensity >= 4) moments.push({ i: s.intensity, line: `- **${d} d${s.day} step ${s.step}**, ${s.feel} ${s.intensity}: "${s.thought}" (${s.action}${s.target ? ` "${s.target}"` : ''}; screen before: ${steps.find((x) => x.step === s.step - 1)?.shot ?? 'first'})` });
    if (s.changed === false && ['tap', 'drag', 'swipe', 'type', 'long_press'].includes(s.action)) dead.push(`- ${d} d${s.day} step ${s.step}: ${s.action} "${s.target ?? s.ref}"${s.hit && s.hit !== s.target ? ` (landed on "${s.hit}")` : ''}${s.result !== 'ok' ? `: ${s.result}` : ''}`);
  }
}
writeFileSync(join(base, 'summary.md'), [
  `# Panel round ${round}`,
  '',
  '| Run | Goal (against app state) | Days | Checks at the end |',
  '| --- | --- | --- | --- |',
  ...rows,
  '',
  '## Strongest moments (intensity 4 and 5)',
  '',
  ...(moments.sort((a, b) => b.i - a.i).map((m) => m.line).slice(0, 40)),
  '',
  '## Touches where nothing happened',
  '',
  ...(dead.length ? dead : ['- none']),
  '',
].join('\n'));
console.log(`summary: ${join(base, 'summary.md')}`);
